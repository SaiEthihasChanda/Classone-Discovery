/** A conference or exhibition the company attends (routes/conferences.routes.ts). People met at the stall become leads. */
import { Schema, model } from 'mongoose';

const conferenceSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    venue: { type: String, trim: true },
    city: { type: String, trim: true },
    startsOn: Date,
    endsOn: Date,
    notes: String,
    /** Open for capturing right now (the team is at the stall). */
    active: { type: Boolean, default: false, index: true },
    createdBy: String,
    /** The unguessable part of the public form link (/f/<token>). */
    token: { type: String, unique: true, sparse: true },
  },
  { timestamps: true, collection: 'conferences' },
);

export const ConferenceModel = model('Conference', conferenceSchema);
