require('dotenv').config();
const express = require('express');
const http = require('http');
const cors = require('cors');
const { Server } = require('socket.io');
const { BlobServiceClient } = require('@azure/storage-blob');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');

const connectDB = require('./db/connect');
const socketHandler = require('./socket');

const Conversation = require('./models/Conversation');
const Message = require('./models/Message');
const User = require('./models/User');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*'
  }
});

app.use(cors());
app.use(express.json());

const blobServiceClient = BlobServiceClient.fromConnectionString(
  process.env.AZURE_STORAGE_CONNECTION_STRING
);

const containerName = 'chatfiles';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024, 
  },
  fileFilter: (req, file, cb) => {
    cb(null, true);
  },
});

async function initializeBlobStorage() {
  try {
    const containerClient = blobServiceClient.getContainerClient(containerName);
    await containerClient.createIfNotExists({
      access: 'blob'
    });
    console.log('✅ Azure Blob Storage container initialized');
  } catch (error) {
    console.error('❌ Failed to initialize Azure Blob Storage:', error);
  }
}

// Helper function to notify participants about new conversation
async function notifyNewConversation(conversationId, excludeUserId = null) {
  try {
    const conversation = await Conversation.findById(conversationId)
      .populate('participants', '_id name email profilePic');
    
    if (!conversation) return;

    // Notify all participants except the one who created it (if specified)
    conversation.participants.forEach(participant => {
      if (excludeUserId && participant._id.toString() === excludeUserId.toString()) {
        return; // Skip the creator
      }
      
      // Emit to all sockets associated with this user's email
      io.emit('newConversation', {
        conversationId: conversation._id,
        conversation: conversation,
        participantEmail: participant.email
      });
    });

    console.log(`🆕 New conversation notification sent for: ${conversationId}`);
  } catch (error) {
    console.error('❌ Error notifying new conversation:', error);
  }
}

// File upload endpoint
app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const { conversationId } = req.body;
    if (!conversationId) {
      return res.status(400).json({ error: 'Conversation ID is required' });
    }

    const timestamp = Date.now();
    const fileExtension = req.file.originalname.split('.').pop();
    const sanitizedFileName = req.file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
    const uniqueFilename = `${timestamp}_${uuidv4()}.${fileExtension}`;
    const blobName = `${conversationId}/${uniqueFilename}`;

    const containerClient = blobServiceClient.getContainerClient(containerName);
    const blockBlobClient = containerClient.getBlockBlobClient(blobName);

    const metadata = {
      originalName: req.file.originalname,
      uploadedAt: new Date().toISOString(),
      conversationId: conversationId,
    };

    await blockBlobClient.upload(req.file.buffer, req.file.buffer.length, {
      blobHTTPHeaders: {
        blobContentType: req.file.mimetype,
        blobContentDisposition: `attachment; filename="${sanitizedFileName}"`,
      },
      metadata,
    });

    const fileUrl = blockBlobClient.url;

    let thumbnailUrl = null;
    if (req.file.mimetype.startsWith('image/')) {
      thumbnailUrl = fileUrl; 
    }

    let duration = null;
    if (req.file.mimetype.startsWith('audio/') || req.file.mimetype.startsWith('video/')) {
      duration = null;
    }

    const fileData = {
      fileUrl,
      fileName: req.file.originalname,
      fileSize: req.file.size,
      mimeType: req.file.mimetype,
      thumbnailUrl,
      duration,
      blobName,
    };

    console.log('📁 File uploaded successfully:', fileData.fileName);
    res.json(fileData);
  } catch (error) {
    console.error('❌ Error uploading file:', error);
    res.status(500).json({ error: 'Failed to upload file' });
  }
});

// File deletion endpoint
app.delete('/api/files/:conversationId/:fileName', async (req, res) => {
  try {
    const { conversationId, fileName } = req.params;
    const blobName = `${conversationId}/${fileName}`;

    const containerClient = blobServiceClient.getContainerClient(containerName);
    const blockBlobClient = containerClient.getBlockBlobClient(blobName);

    await blockBlobClient.deleteIfExists();
    
    console.log('🗑️ File deleted successfully:', fileName);
    res.json({ message: 'File deleted successfully' });
  } catch (error) {
    console.error('❌ Error deleting file:', error);
    res.status(500).json({ error: 'Failed to delete file' });
  }
});

// File metadata endpoint
app.get('/api/files/:conversationId/:fileName/metadata', async (req, res) => {
  try {
    const { conversationId, fileName } = req.params;
    const blobName = `${conversationId}/${fileName}`;

    const containerClient = blobServiceClient.getContainerClient(containerName);
    const blockBlobClient = containerClient.getBlockBlobClient(blobName);

    const properties = await blockBlobClient.getProperties();
    
    res.json({
      fileName,
      fileSize: properties.contentLength,
      mimeType: properties.contentType,
      lastModified: properties.lastModified,
      metadata: properties.metadata,
    });
  } catch (error) {
    console.error('❌ Error fetching file metadata:', error);
    res.status(500).json({ error: 'Failed to fetch file metadata' });
  }
});

// Enhanced user registration with status management
app.post('/api/users/register', async (req, res) => {
  try {
    const { name, email, profilePic, role, type, cc } = req.body;

    if (!name || !email || !type || !cc) {
      return res.status(400).json({ error: 'Name, email, type, and cc are required' });
    }

    let user = await User.findOne({ email });

    if (user) {
      // Update existing user
      if (profilePic && profilePic !== user.profilePic) {
        user.profilePic = profilePic;
      }
      user.status = 'online';
      user.lastSeen = new Date();
      await user.save();

      // Broadcast status update
      io.emit('userStatusUpdate', { 
        userId: user._id, 
        status: 'online',
        lastSeen: new Date()
      });

      return res.json({ user, isNewUser: false });
    }

    // Create new user
    user = await User.create({
      name,
      email,
      role,
      profilePic: profilePic || '',
      type,
      cc,
      status: 'online',
      lastSeen: new Date()
    });

    // Broadcast new user status
    io.emit('userStatusUpdate', { 
      userId: user._id, 
      status: 'online',
      lastSeen: new Date()
    });

    res.status(201).json({ user, isNewUser: true });
  } catch (error) {
    console.error('Error registering user:', error);
    res.status(500).json({ error: 'Failed to register user' });
  }
});

// Get user status
app.get('/api/users/:userId/status', async (req, res) => {
  try {
    const { userId } = req.params;
    
    const user = await User.findById(userId).select('status lastSeen isTyping activeConversations');
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json(user);
  } catch (error) {
    console.error('Error fetching user status:', error);
    res.status(500).json({ error: 'Failed to fetch user status' });
  }
});

// Get multiple users status
app.post('/api/users/status/batch', async (req, res) => {
  try {
    const { userIds } = req.body;
    
    if (!Array.isArray(userIds)) {
      return res.status(400).json({ error: 'userIds must be an array' });
    }

    const users = await User.find({ _id: { $in: userIds } })
      .select('_id name email status lastSeen isTyping activeConversations');

    res.json(users);
  } catch (error) {
    console.error('Error fetching users status:', error);
    res.status(500).json({ error: 'Failed to fetch users status' });
  }
});

// Update user status via REST API
app.patch('/api/users/:userId/status', async (req, res) => {
  try {
    const { userId } = req.params;
    const { status } = req.body;
    
    const validStatuses = ['online', 'offline', 'away', 'busy'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const user = await User.findByIdAndUpdate(userId, {
      status,
      lastSeen: new Date()
    }, { new: true }).select('_id name email status lastSeen');

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Broadcast status update via socket
    io.emit('userStatusUpdate', {
      userId: user._id,
      status: user.status,
      lastSeen: user.lastSeen
    });

    res.json(user);
  } catch (error) {
    console.error('Error updating user status:', error);
    res.status(500).json({ error: 'Failed to update user status' });
  }
});

// Get conversations for user
app.get('/api/conversations/user/:email', async (req, res) => {
  try {
    const { email } = req.params;
    
    const user = await User.findOne({ email });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const conversations = await Conversation.find({
      participants: user._id
    })
    .populate('participants', 'name email status lastSeen profilePic')
    .sort({ updatedAt: -1 });

    const conversationsWithLastMessage = await Promise.all(
      conversations.map(async (conversation) => {
        const lastMessage = await Message.findOne({
          conversationId: conversation._id
        })
        .populate('senderId', 'name email profilePic')
        .sort({ createdAt: -1 });

        return {
          ...conversation.toObject(),
          lastMessage: lastMessage || null
        };
      })
    );

    res.json(conversationsWithLastMessage);
  } catch (error) {
    console.error('Error fetching conversations:', error);
    res.status(500).json({ error: 'Failed to fetch conversations' });
  }
});

// Get user details
app.get('/api/users/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    
    const user = await User.findById(userId).select('name email status lastSeen profilePic');
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json(user);
  } catch (error) {
    console.error('Error fetching user details:', error);
    res.status(500).json({ error: 'Failed to fetch user details' });
  }
});

// Get multiple users
app.post('/api/users/batch', async (req, res) => {
  try {
    const { userIds } = req.body;
    
    if (!Array.isArray(userIds)) {
      return res.status(400).json({ error: 'userIds must be an array' });
    }

    const users = await User.find({ _id: { $in: userIds } })
      .select('name email status lastSeen profilePic');

    res.json(users);
  } catch (error) {
    console.error('Error fetching users batch:', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// Verify user existence
app.post('/api/users/verify-existence', async (req, res) => {
  try {
    const { userIds } = req.body;
    
    if (!Array.isArray(userIds)) {
      return res.status(400).json({ error: 'userIds must be an array' });
    }

    const existingUsers = await User.find({ _id: { $in: userIds } })
      .select('_id name email profilePic');

    const existingUserIds = existingUsers.map(user => user._id.toString());
    
    const deletedUserIds = userIds.filter(id => !existingUserIds.includes(id.toString()));

    const result = {
      existingUsers: existingUsers.map(user => ({
        _id: user._id,
        name: user.name,
        email: user.email,
        profilePic: user.profilePic,
        exists: true
      })),
      deletedUsers: deletedUserIds.map(id => ({
        _id: id,
        name: 'Usuario Eliminado',
        email: null,
        profilePic: 'deleted',
        exists: false
      }))
    };

    res.json(result);
  } catch (error) {
    console.error('Error verifying user existence:', error);
    res.status(500).json({ error: 'Failed to verify user existence' });
  }
});

// Verify conversation participants
app.get('/api/conversations/:conversationId/verify-participants', async (req, res) => {
  try {
    const { conversationId } = req.params;
    
    const conversation = await Conversation.findById(conversationId)
      .populate('participants', '_id name email profilePic');

    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    const participantIds = conversation.participants.map(p => p._id.toString());

    const existingUsers = await User.find({ _id: { $in: participantIds } })
      .select('_id name email profilePic');

    const existingUserIds = existingUsers.map(user => user._id.toString());
    
    const deletedParticipantIds = participantIds.filter(id => !existingUserIds.includes(id));

    const result = {
      conversationId,
      participants: [
        ...existingUsers.map(user => ({
          _id: user._id,
          name: user.name,
          email: user.email,
          profilePic: user.profilePic,
          exists: true
        })),
        ...deletedParticipantIds.map(id => ({
          _id: id,
          name: 'Usuario Eliminado',
          email: null,
          profilePic: 'deleted',
          exists: false
        }))
      ]
    };

    res.json(result);
  } catch (error) {
    console.error('Error verifying conversation participants:', error);
    res.status(500).json({ error: 'Failed to verify conversation participants' });
  }
});

// Get conversation messages
app.get('/api/conversations/:conversationId/messages', async (req, res) => {
  try {
    const { conversationId } = req.params;
    const { page = 1, limit = 50 } = req.query;
    
    const messages = await Message.find({
      conversationId
    })
    .populate('senderId', 'name email profilePic')
    .populate('receiverId', 'name email profilePic')
    .sort({ createdAt: -1 })
    .limit(parseInt(limit))
    .skip((parseInt(page) - 1) * parseInt(limit));

    res.json(messages.reverse());
  } catch (error) {
    console.error('Error fetching messages:', error);
    res.status(500).json({ error: 'Failed to fetch messages' });
  }
});

// Create conversation
app.post('/api/conversations', async (req, res) => {
  try {
    const { participants, isGroup = false, name, initialMessage } = req.body;

    if (!initialMessage || !initialMessage.content || !initialMessage.senderId) {
      return res.status(400).json({ 
        error: 'Initial message with content and senderId is required' 
      });
    }
    
    console.log('📝 Creating conversation with participants:', participants);
    console.log('💬 Initial message:', initialMessage);
    
    let participantIds = [];
    
    if (Array.isArray(participants)) {
      for (const participant of participants) {
        if (typeof participant === 'string') {
          if (participant.includes('@')) {
            const user = await User.findOne({ email: participant });
            if (user) {
              participantIds.push(user._id);
            } else {
              return res.status(400).json({ 
                error: `User with email ${participant} not found` 
              });
            }
          } else {
            participantIds.push(participant);
          }
        } else {
          participantIds.push(participant);
        }
      }
    } else {
      return res.status(400).json({ error: 'Participants must be an array' });
    }

    const existingConversation = await Conversation.findOne({
      participants: { $all: participantIds, $size: participantIds.length },
      isGroup: isGroup
    });

    if (existingConversation) {
      const messageData = {
        conversationId: existingConversation._id,
        senderId: initialMessage.senderId,
        content: initialMessage.content,
        messageType: initialMessage.messageType || 'text',
      };

      if (initialMessage.receiverId) {
        messageData.receiverId = initialMessage.receiverId;
      }

      if (initialMessage.fileData && initialMessage.messageType !== 'text') {
        messageData.fileUrl = initialMessage.fileData.fileUrl;
        messageData.fileName = initialMessage.fileData.fileName;
        messageData.fileSize = initialMessage.fileData.fileSize;
        messageData.mimeType = initialMessage.fileData.mimeType;
        messageData.thumbnailUrl = initialMessage.fileData.thumbnailUrl;
        messageData.duration = initialMessage.fileData.duration;
      }

      const message = await Message.create(messageData);
      const populatedMessage = await Message.findById(message._id)
        .populate('senderId', 'name email profilePic')
        .populate('receiverId', 'name email profilePic');

      // Update conversation's updatedAt
      await Conversation.findByIdAndUpdate(existingConversation._id, {
        updatedAt: new Date()
      });

      const populatedConversation = await Conversation.findById(existingConversation._id)
        .populate('participants', 'name email status lastSeen profilePic');

      // Emit the message to the conversation room
      io.to(existingConversation._id.toString()).emit('receiveMessage', populatedMessage);

      return res.json({
        conversation: populatedConversation,
        message: populatedMessage,
        isNewConversation: false
      });
    }

    // Create new conversation
    const conversation = await Conversation.create({
      participants: participantIds,
      isGroup,
      name
    });

    const messageData = {
      conversationId: conversation._id,
      senderId: initialMessage.senderId,
      content: initialMessage.content,
      messageType: initialMessage.messageType || 'text',
    };

    if (initialMessage.receiverId) {
      messageData.receiverId = initialMessage.receiverId;
    }

    if (initialMessage.fileData && initialMessage.messageType !== 'text') {
      messageData.fileUrl = initialMessage.fileData.fileUrl;
      messageData.fileName = initialMessage.fileData.fileName;
      messageData.fileSize = initialMessage.fileData.fileSize;
      messageData.mimeType = initialMessage.fileData.mimeType;
      messageData.thumbnailUrl = initialMessage.fileData.thumbnailUrl;
      messageData.duration = initialMessage.fileData.duration;
    }

    const message = await Message.create(messageData);
    const populatedMessage = await Message.findById(message._id)
      .populate('senderId', 'name email profilePic')
      .populate('receiverId', 'name email profilePic');

    const populatedConversation = await Conversation.findById(conversation._id)
      .populate('participants', 'name email status lastSeen profilePic');

    // Notify all participants about the new conversation
    await notifyNewConversation(conversation._id, initialMessage.senderId);

    // Emit the initial message to the conversation room
    io.to(conversation._id.toString()).emit('receiveMessage', populatedMessage);

    console.log('✅ Conversation created:', populatedConversation);
    console.log('✅ Initial message created:', populatedMessage);
    
    res.status(201).json({
      conversation: populatedConversation,
      message: populatedMessage,
      isNewConversation: true
    });
  } catch (error) {
    console.error('❌ Error creating conversation:', error);
    res.status(500).json({ error: 'Failed to create conversation' });
  }
});

// Create conversation by emails
app.post('/api/conversations/by-emails', async (req, res) => {
  try {
    const { emails, isGroup = false, name, initialMessage } = req.body;
    
    if (!initialMessage || !initialMessage.content || !initialMessage.senderId) {
      return res.status(400).json({ 
        error: 'Initial message with content and senderId is required' 
      });
    }
    
    console.log('📧 Creating conversation by emails:', emails);
    console.log('💬 Initial message:', initialMessage);
    
    if (!Array.isArray(emails) || emails.length < 2) {
      return res.status(400).json({ 
        error: 'At least 2 email addresses are required' 
      });
    }

    const users = await User.find({ email: { $in: emails } });
    
    if (users.length !== emails.length) {
      const foundEmails = users.map(u => u.email);
      const missingEmails = emails.filter(email => !foundEmails.includes(email));
      return res.status(400).json({ 
        error: `Users not found for emails: ${missingEmails.join(', ')}` 
      });
    }

    const participantIds = users.map(user => user._id);

    const existingConversation = await Conversation.findOne({
      participants: { $all: participantIds, $size: participantIds.length },
      isGroup: isGroup
    });

    if (existingConversation) {
      const messageData = {
        conversationId: existingConversation._id,
        senderId: initialMessage.senderId,
        content: initialMessage.content,
        messageType: initialMessage.messageType || 'text',
      };

      if (initialMessage.receiverId) {
        messageData.receiverId = initialMessage.receiverId;
      }

      if (initialMessage.fileData && initialMessage.messageType !== 'text') {
        messageData.fileUrl = initialMessage.fileData.fileUrl;
        messageData.fileName = initialMessage.fileData.fileName;
        messageData.fileSize = initialMessage.fileData.fileSize;
        messageData.mimeType = initialMessage.fileData.mimeType;
        messageData.thumbnailUrl = initialMessage.fileData.thumbnailUrl;
        messageData.duration = initialMessage.fileData.duration;
      }

      const message = await Message.create(messageData);
      const populatedMessage = await Message.findById(message._id)
        .populate('senderId', 'name email profilePic')
        .populate('receiverId', 'name email profilePic');

      // Update conversation's updatedAt
      await Conversation.findByIdAndUpdate(existingConversation._id, {
        updatedAt: new Date()
      });

      const populatedConversation = await Conversation.findById(existingConversation._id)
        .populate('participants', 'name email status lastSeen profilePic');

      // Emit the message to the conversation room
      io.to(existingConversation._id.toString()).emit('receiveMessage', populatedMessage);

      return res.json({
        conversation: populatedConversation,
        message: populatedMessage,
        isNewConversation: false
      });
    }

    // Create new conversation
    const conversation = await Conversation.create({
      participants: participantIds,
      isGroup,
      name: name || (isGroup ? 'Group Chat' : null)
    });

    const messageData = {
      conversationId: conversation._id,
      senderId: initialMessage.senderId,
      content: initialMessage.content,
      messageType: initialMessage.messageType || 'text',
    };

    if (initialMessage.receiverId) {
      messageData.receiverId = initialMessage.receiverId;
    }

    if (initialMessage.fileData && initialMessage.messageType !== 'text') {
      messageData.fileUrl = initialMessage.fileData.fileUrl;
      messageData.fileName = initialMessage.fileData.fileName;
      messageData.fileSize = initialMessage.fileData.fileSize;
      messageData.mimeType = initialMessage.fileData.mimeType;
      messageData.thumbnailUrl = initialMessage.fileData.thumbnailUrl;
      messageData.duration = initialMessage.fileData.duration;
    }

    const message = await Message.create(messageData);
    const populatedMessage = await Message.findById(message._id)
      .populate('senderId', 'name email profilePic')
      .populate('receiverId', 'name email profilePic');

    const populatedConversation = await Conversation.findById(conversation._id)
      .populate('participants', 'name email status lastSeen profilePic');

    // Notify all participants about the new conversation
    await notifyNewConversation(conversation._id, initialMessage.senderId);

    // Emit the initial message to the conversation room
    io.to(conversation._id.toString()).emit('receiveMessage', populatedMessage);

    console.log('✅ Conversation created by emails:', populatedConversation);
    console.log('✅ Initial message created:', populatedMessage);
    
    res.status(201).json({
      conversation: populatedConversation,
      message: populatedMessage,
      isNewConversation: true
    });
  } catch (error) {
    console.error('❌ Error creating conversation by emails:', error);
    res.status(500).json({ error: 'Failed to create conversation' });
  }
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

// Test endpoint
app.get('/api/users/test', (req, res) => {
  res.json({ message: 'Server is reachable' });
});

// Initialize database and blob storage
async function initialize() {
  await connectDB();
  await initializeBlobStorage();
  socketHandler(io);
}

initialize();

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
});