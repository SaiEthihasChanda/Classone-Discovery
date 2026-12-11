/** A mail someone started writing and has not sent: saved as they type, private to their mailbox. */
import { Schema, model } from 'mongoose';

const mailDraftSchema = new Schema(
  {
    mailbox: { type: String, required: true, lowercase: true },
    /** `reply:<conversation id>`, or `new:<random id>` for a new message. */
    key: { type: String, required: true },
    threadId: String,
    to: { type: [String], default: [] },
    cc: { type: [String], default: [] },
    bcc: { type: [String], default: [] },
    replyAll: Boolean,
    subject: { type: String, default: '' },
    html: { type: String, default: '' },
    text: { type: String, default: '' },
    /** Uploaded files (services/email/attachments.ts). */
    files: [{ _id: false, id: String, name: String, size: Number }],
    /** The mail being forwarded (SavedDraft in services/email/mailDrafts.ts). */
    forward: { type: Schema.Types.Mixed },
  },
  { collection: 'mail_drafts', timestamps: true, versionKey: false },
);
mailDraftSchema.index({ mailbox: 1, key: 1 }, { unique: true });

export const MailDraftModel = model('MailDraft', mailDraftSchema);
