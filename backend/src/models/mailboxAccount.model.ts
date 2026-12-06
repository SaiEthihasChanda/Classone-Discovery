/** One signed-in person's connected Gmail (services/email/mailboxService.ts). The refresh token never leaves the server. */
import { Schema, model } from 'mongoose';

const mailboxAccountSchema = new Schema(
  {
    /** The person's app sign-in email, lowercase: the key every conversation of theirs carries as `mailbox`. */
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    /** The Gmail address they connected (normally the same). */
    gmailAddress: { type: String, required: true, lowercase: true },
    refreshToken: { type: String, required: true },
    connectedAt: { type: Date, default: Date.now },
    lastOkAt: Date,
    lastError: String,
  },
  { timestamps: true, collection: 'mailbox_accounts' },
);

export const MailboxAccountModel = model('MailboxAccount', mailboxAccountSchema);
