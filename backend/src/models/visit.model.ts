/**
 * Visits are planned by place, not by person: people register interest (a visit request), requests
 * pool by city and state, and an admin plans a trip — one executive, one or more days, everyone
 * interested in that area. See services/visits/visitService.ts.
 */
import { Schema, model } from 'mongoose';

/**
 * waiting: in the area's waiting list · planned: on a trip, not told yet · invited: told the date, no answer ·
 * confirmed · declined: can't make that trip (back in the waiting list) · met · not_met (back in the waiting
 * list) · withdrawn: no longer wants a visit.
 */
export const REQUEST_STATUSES = ['waiting', 'planned', 'invited', 'confirmed', 'declined', 'met', 'not_met', 'withdrawn'] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
/** Requests still in play — one per person at a time. */
export const OPEN_STATUSES: RequestStatus[] = ['waiting', 'planned', 'invited', 'confirmed', 'declined', 'not_met'];
/** Requests available for the next trip: the area waiting lists. */
export const POOL_STATUSES: RequestStatus[] = ['waiting', 'declined', 'not_met'];
export const REQUEST_SOURCES = ['interest_page', 'email', 'website_enquiry', 'team'] as const;
/** How a change reached us: the customer on the web or by email, a phone call recorded by the team, or the app. */
export const VIA = ['web', 'email', 'phone', 'app', 'system'] as const;

const pointSchema = new Schema({ at: { type: Date, required: true }, lat: Number, lng: Number, accuracy: Number }, { _id: false });

const historySchema = new Schema(
  {
    at: { type: Date, required: true },
    action: { type: String, required: true },
    via: { type: String, enum: VIA, required: true },
    by: String,
    byName: String,
    note: String,
  },
  { _id: false },
);

const visitRequestSchema = new Schema(
  {
    leadId: { type: String, index: true },
    email: { type: String, lowercase: true, trim: true, index: true },
    name: { type: String, required: true, trim: true },
    phone: String,
    institution: String,
    department: String,
    address: String,
    city: { type: String, trim: true },
    state: { type: String, trim: true },
    pincode: String,
    lat: Number,
    lng: Number,
    /** What they want to see, and when suits them — free text, as they said it. */
    interest: String,
    preferredWeeks: String,
    source: { type: String, enum: REQUEST_SOURCES, required: true },
    status: { type: String, enum: REQUEST_STATUSES, default: 'waiting', index: true },
    tripId: { type: String, index: true },
    /** Confirmed or declined by phone: no confirmation emails or reminders go to them for this trip. */
    answeredByPhone: Boolean,
    invitedAt: Date,
    remindedAt: Date,
    respondedAt: Date,
    checkIn: pointSchema,
    checkOut: pointSchema,
    outcome: String,
    history: { type: [historySchema], default: [] },
  },
  { collection: 'visit_requests', timestamps: true, versionKey: false },
);
visitRequestSchema.index({ status: 1, state: 1, city: 1 });

export const VisitRequestModel = model('VisitRequest', visitRequestSchema);

export const TRIP_STATUSES = ['planned', 'invited', 'in_progress', 'done', 'cancelled'] as const;
export type TripStatus = (typeof TRIP_STATUSES)[number];

const tripSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    city: String,
    state: String,
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    assignee: { type: String, lowercase: true, trim: true, index: true },
    assigneeName: String,
    notes: String,
    status: { type: String, enum: TRIP_STATUSES, default: 'planned', index: true },
    /** The calendar entry for the trip (schedule_events). */
    eventId: String,
    createdBy: String,
  },
  { collection: 'trips', timestamps: true, versionKey: false },
);

export const TripModel = model('Trip', tripSchema);

/** Where an institute is, looked up once (OpenAlex) or set by a planner, and reused for everyone there. */
const instituteLocationSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    name: String,
    city: String,
    state: String,
    lat: Number,
    lng: Number,
    source: { type: String, enum: ['openalex', 'planner', 'request'] },
  },
  { collection: 'institute_locations', timestamps: true, versionKey: false },
);

export const InstituteLocationModel = model('InstituteLocation', instituteLocationSchema);
