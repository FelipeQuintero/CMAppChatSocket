const mongoose = require('mongoose');

const conversationSchema = new mongoose.Schema({
  participants: [mongoose.Schema.Types.ObjectId],
  createdAt: { type: Date, default: Date.now },
  isGroup: { type: Boolean, default: false },
  name: String
});

module.exports = mongoose.model('Conversation', conversationSchema);
