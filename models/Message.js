const mongoose = require('mongoose');

const messageSchema = new mongoose.Schema({
  conversationId: mongoose.Schema.Types.ObjectId,
  senderId: mongoose.Schema.Types.ObjectId,
  receiverId: mongoose.Schema.Types.ObjectId,
  messageType: { 
    type: String, 
    default: 'text',
    enum: ['text', 'image', 'video', 'audio', 'document', 'file']
  },
  content: String,
  fileUrl: String,
  fileName: String,
  fileSize: Number,
  mimeType: String,
  thumbnailUrl: String, 
  duration: Number, 
  createdAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model('Message', messageSchema);