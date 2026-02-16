const crypto = require('crypto');
const Message = require('./models/Message');
const User = require('./models/User');
const Conversation = require('./models/Conversation');

async function sendFCMNotification(receiverCedula, senderName, messageContent) {
  try {
    const fcmPayload = {
      cedulas: [receiverCedula],
      partitionKey: "Chat",
      rowKey: crypto.randomUUID(),
      title: `${senderName}`,
      message: messageContent || "You have a new message",
      targetModelName: receiverCedula,
      screen: "Chat",
    };

    const response = await fetch('https://pushnotificationscm-bscwfadsehgrhtez.brazilsouth-01.azurewebsites.net/api/fcm', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(fcmPayload)
    });

    if (!response.ok) {
      console.error('❌ FCM notification failed:', response.status, response);
    } else {
      console.log(`🔔 FCM notification sent to ${receiverCedula}`);
    }
  } catch (error) {
    console.error('❌ Error sending FCM notification:', error);
  }
}

const socketHandler = (io) => {
  // Enhanced user tracking maps
  const userSockets = new Map(); // userId -> socketId
  const socketUsers = new Map(); // socketId -> userId
  const userHeartbeats = new Map(); // userId -> timestamp
  const userRooms = new Map(); // userId -> Set of roomIds

  // Configuration constants
  const HEARTBEAT_INTERVAL = 30000; // 30 seconds
  const OFFLINE_TIMEOUT = 60000; // 1 minute
  const VALID_STATUSES = ['online', 'offline', 'away', 'busy'];

  // Periodic cleanup for inactive users
  const cleanupInterval = setInterval(async () => {
    const now = Date.now();
    for (const [userId, lastHeartbeat] of userHeartbeats.entries()) {
      if (now - lastHeartbeat > OFFLINE_TIMEOUT) {
        await setUserOffline(userId);
        userHeartbeats.delete(userId);
      }
    }
  }, HEARTBEAT_INTERVAL);

  // Enhanced user online status management
  async function setUserOnline(userId, socketId) {
    try {
      const updateResult = await User.findByIdAndUpdate(userId, {
        status: 'online',
        lastSeen: new Date()
      }, { new: true });

      if (!updateResult) {
        console.error(`❌ User ${userId} not found when setting online`);
        return;
      }

      userSockets.set(userId, socketId);
      socketUsers.set(socketId, userId);
      userHeartbeats.set(userId, Date.now());

      // Broadcast status update to all clients
      io.emit('userStatusUpdate', { 
        userId, 
        status: 'online',
        lastSeen: new Date()
      });

      console.log(`✅ User ${userId} set to online`);
    } catch (error) {
      console.error('❌ Error setting user online:', error);
    }
  }

  // Enhanced user offline status management
  async function setUserOffline(userId) {
    try {
      const updateResult = await User.findByIdAndUpdate(userId, {
        status: 'offline',
        lastSeen: new Date(),
        isTyping: false,
        activeConversations: []
      }, { new: true });

      if (!updateResult) {
        console.error(`❌ User ${userId} not found when setting offline`);
        return;
      }

      // Clean up tracking maps
      const socketId = userSockets.get(userId);
      if (socketId) {
        userSockets.delete(userId);
        socketUsers.delete(socketId);
      }
      userHeartbeats.delete(userId);
      userRooms.delete(userId);

      // Broadcast status update to all clients
      io.emit('userStatusUpdate', { 
        userId, 
        status: 'offline',
        lastSeen: new Date()
      });

      console.log(`❌ User ${userId} set to offline`);
    } catch (error) {
      console.error('❌ Error setting user offline:', error);
    }
  }

  // Enhanced status update function
  async function updateUserStatus(userId, status) {
    try {
      if (!VALID_STATUSES.includes(status)) {
        throw new Error(`Invalid status: ${status}`);
      }

      const updateResult = await User.findByIdAndUpdate(userId, { 
        status, 
        lastSeen: new Date() 
      }, { new: true });

      if (!updateResult) {
        throw new Error(`User ${userId} not found`);
      }
      
      userHeartbeats.set(userId, Date.now());
      
      // Broadcast status update to all connected clients
      io.emit('userStatusUpdate', { 
        userId, 
        status,
        lastSeen: new Date()
      });
      
      console.log(`👤 User ${userId} status updated to: ${status}`);
      return updateResult;
    } catch (error) {
      console.error('❌ Error updating user status:', error);
      throw error;
    }
  }

  // Socket connection handler
  io.on('connection', (socket) => {
    console.log('🟢 New client connected:', socket.id);

    // Enhanced user registration with immediate status update
    socket.on('registerSocket', async ({ userId, userEmail, type }) => {
      try {
        if (!userId) {
          socket.emit('registrationError', { error: 'User ID is required' });
          return;
        }

        socket.userId = userId;
        socket.userEmail = userEmail;
        socket.userType = type;
        
        await setUserOnline(userId, socket.id);
        
        socket.emit('registrationSuccess', { 
          userId, 
          socketId: socket.id,
          status: 'online'
        });
        
        console.log(`👤 User ${userId} (${userEmail}) of type ${type} registered with socket ${socket.id}`);
      } catch (error) {
        console.error('❌ Error registering socket:', error);
        socket.emit('registrationError', { error: 'Failed to register socket' });
      }
    });

    // Enhanced heartbeat with user activity tracking
    socket.on('heartbeat', async ({ userId }) => {
      try {
        if (!userId) return;

        userHeartbeats.set(userId, Date.now());
        
        // Update lastSeen in database periodically
        await User.findByIdAndUpdate(userId, { lastSeen: new Date() });
        
        socket.emit('heartbeatAck', { timestamp: Date.now() });
      } catch (error) {
        console.error('❌ Error processing heartbeat:', error);
      }
    });

    // Enhanced status update with validation and error handling
    socket.on('updateUserStatus', async ({ userId, status }) => {
      try {
        if (!userId || !status) {
          socket.emit('statusError', { error: 'User ID and status are required' });
          return;
        }

        if (!VALID_STATUSES.includes(status)) {
          socket.emit('statusError', { error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}` });
          return;
        }

        await updateUserStatus(userId, status);
        socket.emit('statusUpdateSuccess', { userId, status });
        
      } catch (error) {
        console.error('❌ Error updating user status:', error);
        socket.emit('statusError', { error: error.message });
      }
    });

    // Enhanced room management with better tracking
    socket.on('joinRoom', async (roomId) => {
      try {
        if (!roomId) {
          socket.emit('roomError', { error: 'Room ID is required' });
          return;
        }

        socket.join(roomId);
        
        if (socket.userId) {
          // Track user's active rooms
          if (!userRooms.has(socket.userId)) {
            userRooms.set(socket.userId, new Set());
          }
          userRooms.get(socket.userId).add(roomId);

          // Update database
          await User.findByIdAndUpdate(socket.userId, {
            $addToSet: { activeConversations: roomId },
            lastSeen: new Date()
          });
          
          userHeartbeats.set(socket.userId, Date.now());
        }
        
        socket.emit('roomJoined', { roomId });
        console.log(`👥 User ${socket.userId || socket.id} joined room: ${roomId}`);
      } catch (error) {
        console.error('❌ Error joining room:', error);
        socket.emit('roomError', { error: 'Failed to join room' });
      }
    });

    socket.on('leaveRoom', async (roomId) => {
      try {
        if (!roomId) {
          socket.emit('roomError', { error: 'Room ID is required' });
          return;
        }

        socket.leave(roomId);
        
        if (socket.userId) {
          // Update user's active rooms tracking
          if (userRooms.has(socket.userId)) {
            userRooms.get(socket.userId).delete(roomId);
          }

          // Update database
          await User.findByIdAndUpdate(socket.userId, {
            $pull: { activeConversations: roomId },
            lastSeen: new Date()
          });
        }
        
        socket.emit('roomLeft', { roomId });
        console.log(`👋 User ${socket.userId || socket.id} left room: ${roomId}`);
      } catch (error) {
        console.error('❌ Error leaving room:', error);
        socket.emit('roomError', { error: 'Failed to leave room' });
      }
    });

    // Enhanced typing indicators with better error handling
    socket.on('typing', async ({ roomId, userId, isTyping }) => {
      try {
        if (!roomId || !userId || typeof isTyping !== 'boolean') {
          socket.emit('typingError', { error: 'Room ID, User ID, and typing status are required' });
          return;
        }

        await User.findByIdAndUpdate(userId, { 
          isTyping: isTyping,
          lastSeen: new Date()
        });
        
        socket.to(roomId).emit('userTyping', { userId, isTyping, roomId });
        userHeartbeats.set(userId, Date.now());
        
      } catch (error) {
        console.error('❌ Error updating typing status:', error);
        socket.emit('typingError', { error: 'Failed to update typing status' });
      }
    });

    // Enhanced message handling with better validation
    socket.on('sendMessage', async ({ roomId, senderId, content, messageType = 'text', fileData, receiverId }) => {
      try {
        if (!roomId || !senderId) {
          socket.emit('messageError', { error: 'Room ID and Sender ID are required' });
          return;
        }

        // Update sender activity
        userHeartbeats.set(senderId, Date.now());
        await User.findByIdAndUpdate(senderId, { 
          lastSeen: new Date(),
          isTyping: false 
        });

        const messageData = {
          conversationId: roomId,
          senderId,
          content: content || '',
          messageType,
        };

        if (receiverId) {
          messageData.receiverId = receiverId;
        }

        if (fileData && messageType !== 'text') {
          messageData.fileUrl = fileData.fileUrl;
          messageData.fileName = fileData.fileName;
          messageData.fileSize = fileData.fileSize;
          messageData.mimeType = fileData.mimeType;
          messageData.thumbnailUrl = fileData.thumbnailUrl;
          messageData.duration = fileData.duration;
          
          if (!content) {
            messageData.content = fileData.fileName;
          }
        }

        const message = await Message.create(messageData);

        await Conversation.findByIdAndUpdate(roomId, {
          updatedAt: new Date()
        });

        const populatedMessage = await Message.findById(message._id)
          .populate('senderId', 'name email profilePic')
          .populate('receiverId', 'name email profilePic');

        io.to(roomId).emit('receiveMessage', populatedMessage);

        console.log("Receiver ID: ", receiverId);
        // Send FCM notification if needed
        if (receiverId) {
          try {
            const receiver = await User.findById(receiverId);
            const sender = await User.findById(senderId);
            
            if (receiver && sender) {
              console.log("Sending FCM notification to: ", receiver.cc);
              await sendFCMNotification(receiver.cc, sender.name, content);
            }
          } catch (fcmError) {
            console.error('❌ FCM notification error:', fcmError);
          }
        }

        socket.emit('messageSent', { messageId: message._id });
        console.log(`📨 ${messageType} message sent in room ${roomId} by ${senderId}`);

      } catch (error) {
        console.error('❌ Error sending message:', error);
        socket.emit('messageError', { error: 'Failed to send message' });
      }
    });

    // Get online users in a room
    socket.on('getOnlineUsers', async ({ roomId }) => {
      try {
        if (!roomId) {
          socket.emit('onlineUsersError', { error: 'Room ID is required' });
          return;
        }

        const conversation = await Conversation.findById(roomId).populate('participants');
        if (!conversation) {
          socket.emit('onlineUsersError', { error: 'Conversation not found' });
          return;
        }

        const onlineUsers = conversation.participants.filter(user => 
          userSockets.has(user._id.toString())
        );

        socket.emit('onlineUsers', { roomId, users: onlineUsers });
      } catch (error) {
        console.error('❌ Error getting online users:', error);
        socket.emit('onlineUsersError', { error: 'Failed to get online users' });
      }
    });

    // Enhanced disconnect handling with comprehensive cleanup
    socket.on('disconnect', async (reason) => {
      console.log('🔴 Client disconnected:', socket.id, 'Reason:', reason);
      
      const userId = socketUsers.get(socket.id);
      if (userId) {
        await setUserOffline(userId);
        
        // Clean up user's room tracking
        userRooms.delete(userId);
      }
    });

    // Enhanced error handling
    socket.on('error', (error) => {
      console.error('🔴 Socket error for', socket.id, ':', error);
      socket.emit('socketError', { error: 'Socket error occurred' });
    });

    // Connection acknowledgment
    socket.emit('connected', { 
      socketId: socket.id, 
      timestamp: new Date(),
      serverStatus: 'ready'
    });
  });

  // Cleanup interval on server shutdown
  process.on('SIGTERM', () => {
    console.log('🛑 Server shutting down, cleaning up intervals...');
    clearInterval(cleanupInterval);
  });

  process.on('SIGINT', () => {
    console.log('🛑 Server shutting down, cleaning up intervals...');
    clearInterval(cleanupInterval);
  });
};

module.exports = socketHandler;