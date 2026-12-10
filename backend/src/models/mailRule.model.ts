/**
 * What the team has taught the mail sorter (services/email/mailClassifier.ts): a sender — one address or a
 * whole domain — whose mail is spam/promotional, or genuine even though Gmail files it under Promotions or
 * Updates. Shared by every mailbox, so one person's "Mark as spam" helps everyone.
 */
import { Schema, model } from 'mongoose';

const mailRuleSchema = new Schema(
  {
    /** "someone@example.com", or "@example.com" for everyone at that domain. Lowercase. */
    pattern: { type: String, required: true, unique: true, lowercase: true, trim: true },
    kind: { type: String, enum: ['spam', 'genuine'], required: true },
    createdBy: String,
  },
  { collection: 'mail_rules', timestamps: true, versionKey: false },
);

export const MailRuleModel = model('MailRule', mailRuleSchema);
