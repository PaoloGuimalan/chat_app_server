const mongoose = require("mongoose");

const usermessage = mongoose.Schema({
  messageID: { type: mongoose.Schema.Types.Mixed, require: true },
  conversationID: { type: mongoose.Schema.Types.Mixed, require: true },
  pendingID: { type: mongoose.Schema.Types.Mixed, require: true },
  sender: { type: mongoose.Schema.Types.Mixed, require: true },
  receivers: [{ type: mongoose.Schema.Types.Mixed, require: true }],
  seeners: [{ type: mongoose.Schema.Types.Mixed, require: true }],
  content: { type: mongoose.Schema.Types.Mixed, require: true },
  messageDate: { type: Date, default: Date.now, required: true },
  isReply: { type: Boolean, require: true },
  replyingTo: { type: mongoose.Schema.Types.Mixed, require: true },
  reactions: [{ type: mongoose.Schema.Types.Mixed, require: true }],
  isDeleted: { type: Boolean, require: true },
  messageType: { type: mongoose.Schema.Types.Mixed, require: true },
  postType: { type: String },
  conversationType: { type: mongoose.Schema.Types.Mixed, require: true },
  linkPreview: { type: mongoose.Schema.Types.Mixed, required: false },
  attachment: { type: mongoose.Schema.Types.Mixed, required: false }, // { fileId, url, name, mime, kind, size, status }
  isPinned: { type: Boolean, default: false, require: false },
});

// One conversation, newest first - the order the chat and the shared-files
// tabs (/m/conversationfiles) both page in, with _id as the tie-break. Built
// by mongoose's autoIndex when the server starts.
usermessage.index({ conversationID: 1, messageDate: -1, _id: -1 });

module.exports = mongoose.model("UserMessage", usermessage, "messages");
