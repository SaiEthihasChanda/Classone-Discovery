/** A mail on its way out: waiting a few seconds so it can be undone, or for the time it was scheduled for (services/email/outbox.ts). */
import { Schema, model } from 'mongoose';

const mailOutboxSchema = new Schema(
  {
    mailbox: { type: String, required: true, lowercase: true, index: true },
    /** Who pressed Send. */
    sentBy: String,
    /** What to send (MailJob in outbox.ts). */
    job: { type: Schema.Types.Mixed, required: true },
    /** The conversation it is on; unset for a new message. */
    threadId: String,
    /** Chosen by the person, rather than the short wait for Undo. */
    scheduled: { type: Boolean, default: false },
    sendAt: { type: Date, required: true },
    status: { type: String, enum: ['waiting', 'sending', 'failed'], default: 'waiting' },
    error: String,
  },
  { collection: 'mail_outbox', timestamps: true, versionKey: false, minimize: false },
);
mailOutboxSchema.index({ status: 1, sendAt: 1 });

export const MailOutboxModel = model('MailOutbox', mailOutboxSchema);
