const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  name: { type: String, required: true },
  email: { type: String, required: true, unique: true },
  status: { 
    type: String, 
    default: 'offline', 
    enum: ['online', 'offline'] 
  },
  lastSeen: { type: Date, default: Date.now },
  profilePic: { type: String, default: '' },
  type: { type: String, required: true, enum: ['personal', 'model'] },
  cc: { type: String, required: true, unique: true },
  isTyping: { type: Boolean, default: false },
  activeConversations: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Conversation' }],
  createdAt: { type: Date, default: Date.now }
});

userSchema.index({ email: 1 });
userSchema.index({ status: 1 });

module.exports = mongoose.model('User', userSchema);