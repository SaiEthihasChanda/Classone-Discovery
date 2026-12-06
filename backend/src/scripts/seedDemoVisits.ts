/**
 * Adds visit requests and trips to the DEMO database (fictional people at example.edu — never emailed).
 * Run after seedDemo:  MONGO_DB_NAME=classone_demo npx tsx src/scripts/seedDemoVisits.ts
 */
import mongoose from 'mongoose';
import { env } from '../config/env.js';

if (env.MONGO_DB_NAME !== 'classone_demo') {
  console.error('Demo database only.');
  process.exit(1);
}
await mongoose.connect(env.MONGO_URI, { dbName: env.MONGO_DB_NAME });
const v = await import('../services/visits/visitService.js');
const { VisitRequestModel, TripModel } = await import('../models/visit.model.js');
const { ScheduleEventModel } = await import('../models/scheduleEvent.model.js');
const { setState } = await import('../models/systemState.model.js');

await VisitRequestModel.deleteMany({});
const old = await TripModel.find({}, { _id: 1 }).lean();
await ScheduleEventModel.deleteMany({ tripId: { $in: old.map((t) => String(t._id)) } });
await TripModel.deleteMany({});
await setState('visitSettings', { cityThreshold: 5, stateThreshold: 8, maxWaitWeeks: 4 });
v.setLocationLookup(async () => null);

const admin = { email: 'saiethihaschanda@gmail.com', name: 'Sai Ethihas Chanda' };
const priya = { email: 'priya.nair@example.edu', name: 'Priya Nair' };
const D = 86_400_000;
const people: Array<[string, string, string, string, string, 'interest_page' | 'email' | 'website_enquiry' | 'team', number, string?]> = [
  // name, institute, dept, city, state, source, days waiting, interest
  ['Dr. Kavya Raman', 'Indian Institute of Technology Madras', 'Chemistry', 'Chennai', 'Tamil Nadu', 'interest_page', 26, 'EIS on coin cells'],
  ['Prof. Arvind Kulkarni', 'Anna University', 'Chemical Engineering', 'Chennai', 'Tamil Nadu', 'email', 21, 'Corrosion measurements on coated steel'],
  ['Dr. Meera Pillai', 'CSIR-Central Leather Research Institute', 'Biosensors lab', 'Chennai', 'Tamil Nadu', 'website_enquiry', 18, 'Portable potentiostat for field use'],
  ['Dr. Rohan Desai', 'SRM Institute of Science and Technology', 'Physics', 'Chennai', 'Tamil Nadu', 'team', 12, 'Supercapacitor testing'],
  ['Prof. Sneha Joshi', 'Indian Institute of Technology Madras', 'Metallurgy', 'Chennai', 'Tamil Nadu', 'interest_page', 9],
  ['Dr. Imran Sheikh', 'Sathyabama Institute of Science and Technology', 'Nanotechnology', 'Chennai', 'Tamil Nadu', 'interest_page', 4, 'Multi-channel battery cycling'],
  ['Dr. Lakshmi Narayanan', 'PSG College of Technology', 'Chemistry', 'Coimbatore', 'Tamil Nadu', 'email', 33, 'Glucose sensor workshop for students'],
  ['Dr. Farhan Ali', 'Amrita Vishwa Vidyapeetham', 'Sensors lab', 'Coimbatore', 'Tamil Nadu', 'team', 7],
  ['Prof. Vikram Menon', 'Indian Institute of Science', 'Solid State and Structural Chemistry', 'Bengaluru', 'Karnataka', 'interest_page', 15, 'Impedance of solid electrolytes'],
  ['Dr. Divya Rao', 'Jawaharlal Nehru Centre for Advanced Scientific Research', 'Chemistry', 'Bengaluru', 'Karnataka', 'email', 11],
  ['Dr. Suresh Banerjee', 'Christ University', 'Chemistry', 'Bengaluru', 'Karnataka', 'website_enquiry', 6, 'Teaching kit for electrochemistry'],
  ['Prof. Nisha Gupta', 'Indian Institute of Technology Bombay', 'Energy Science', 'Mumbai', 'Maharashtra', 'interest_page', 10, 'Fuel-cell testing'],
  ['Dr. Rahul Verma', 'Institute of Chemical Technology', 'Chemical Engineering', 'Mumbai', 'Maharashtra', 'team', 3],
  ['Dr. Pooja Hegde', 'Indian Institute of Science Education and Research Pune', 'Chemistry', 'Pune', 'Maharashtra', 'interest_page', 8],
  ['Dr. Aditya Chatterjee', 'Visvesvaraya National Institute of Technology', 'Metallurgy', 'Nagpur', 'Maharashtra', 'email', 14],
  ['Dr. Swati Kapoor', 'Savitribai Phule Pune University', 'Chemistry', 'Pune', 'Maharashtra', 'website_enquiry', 19, 'Battery materials'],
  ['Prof. Manoj Bhat', 'Indian Institute of Technology Bombay', 'Chemistry', 'Mumbai', 'Maharashtra', 'email', 16],
  ['Dr. Ritu Sinha', 'Bhabha Atomic Research Centre', 'Materials', 'Mumbai', 'Maharashtra', 'interest_page', 13, 'Corrosion of reactor alloys'],
  ['Dr. Harish Ghosh', 'Indian Institute of Technology Bombay', 'Energy Science', 'Mumbai', 'Maharashtra', 'team', 1],
  ['Dr. Bhavna Dutta', 'Indian Institute of Science', 'Materials Research Centre', 'Bengaluru', 'Karnataka', 'interest_page', 30, 'Thin-film electrodes'],
  ['Dr. Karthik Iyer', 'BITS Pilani Hyderabad Campus', 'Chemistry', 'Hyderabad', 'Telangana', 'interest_page', 2],
  ['Dr. Neha Saxena', 'Startup lab', 'R&D', '', '', 'team', 5, 'Called from a trade-show lead — city not known yet'],
];
const ids: Record<string, string> = {};
for (const [name, institution, department, city, state, source, days, interest] of people) {
  const email = `${name.replace(/^(Dr|Prof)\.\s+/, '').toLowerCase().replace(/\s+/g, '.')}@example.edu`;
  const r = await v.registerInterest({ name, email, institution, department, city: city || undefined, state: state || undefined, phone: `+91 9${Math.floor(100000000 + Math.random() * 899999999)}`, address: city ? `${department} block, main campus` : undefined, interest }, source, source === 'team' ? 'phone' : source === 'email' ? 'email' : 'web', source === 'team' ? admin : undefined, source === 'team' ? 'Called the office asking for a visit' : undefined);
  ids[name] = r.id;
  const at = new Date(Date.now() - days * D);
  // Straight to the collection: Mongoose keeps createdAt fixed.
  await VisitRequestModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(r.id) }, { $set: { createdAt: at, 'history.0.at': at } });
}

// A Chennai trip under way today, with Sai (the demo's signed-in user, so My visits shows the trip): some confirmed online, one by phone, one met, one with her now.
const chennai = ['Dr. Kavya Raman', 'Prof. Arvind Kulkarni', 'Dr. Meera Pillai', 'Dr. Rohan Desai', 'Prof. Sneha Joshi'].map((n) => ids[n]!);
const today = new Date();
const trip = await v.createTrip({ requestIds: chennai, startDate: today, endDate: today, assignee: admin.email, notes: 'Carry the PalmSens4 demo kit and the coin-cell holder.' }, admin);
await v.inviteTrip(trip.id, admin);
await v.recordAction(ids['Dr. Kavya Raman']!, 'confirm', { via: 'web' });
await v.recordAction(ids['Prof. Arvind Kulkarni']!, 'confirm', { via: 'phone', note: 'Free after 2 pm; meet at the CEG lab block', sendEmail: false }, admin);
await v.recordAction(ids['Dr. Meera Pillai']!, 'decline', { via: 'web', note: 'Travelling that week — January would suit' });
await v.recordAction(ids['Dr. Rohan Desai']!, 'confirm', { via: 'phone', note: 'Prefers the morning' }, admin);
const H = 3_600_000;
await VisitRequestModel.updateOne({ _id: ids['Dr. Rohan Desai'] }, { $set: { checkIn: { at: new Date(Date.now() - 3 * H), lat: 12.823, lng: 80.044 }, checkOut: { at: new Date(Date.now() - 2 * H), lat: 12.823, lng: 80.044 } } });
await v.recordAction(ids['Dr. Rohan Desai']!, 'met', { via: 'app', note: 'Demoed MultiPalmSens4; wants a quote for 4 channels' }, admin);
await VisitRequestModel.updateOne({ _id: ids['Dr. Kavya Raman'] }, { $set: { checkIn: { at: new Date(Date.now() - 20 * 60_000), lat: 12.991, lng: 80.233, accuracy: 15 } } });
await TripModel.updateOne({ _id: trip.id }, { $set: { status: 'in_progress' } });

// A finished Bengaluru trip last month.
const past = await v.registerInterest({ name: 'Dr. Ishita Mishra', email: 'ishita.mishra@example.edu', institution: 'Indian Institute of Science', city: 'Bengaluru', state: 'Karnataka' }, 'interest_page', 'web');
const past2 = await v.registerInterest({ name: 'Dr. Gaurav Reddy', email: 'gaurav.reddy@example.edu', institution: 'Bangalore University', city: 'Bengaluru', state: 'Karnataka' }, 'email', 'email');
const pt = await v.createTrip({ requestIds: [past.id, past2.id], startDate: new Date(Date.now() - 24 * D), endDate: new Date(Date.now() - 23 * D), assignee: 'arjun.mehta@example.edu' }, admin);
await v.recordAction(past.id, 'confirm', { via: 'phone' }, admin);
await v.recordAction(past.id, 'met', { via: 'app', note: 'Ordered an EmStat4S' }, { email: 'arjun.mehta@example.edu', name: 'Arjun Mehta' });
await v.recordAction(past2.id, 'confirm', { via: 'web' });
await v.finishTrip(pt.id, admin);

// A Coimbatore trip planned for next week, nobody told yet.
await v.createTrip({ requestIds: [ids['Dr. Lakshmi Narayanan']!], startDate: new Date(Date.now() + 9 * D), endDate: new Date(Date.now() + 9 * D), assignee: 'rahul.verma@example.edu', title: 'Trip — Coimbatore (PSG workshop)' }, admin);

console.log('visit requests:', await VisitRequestModel.countDocuments(), 'trips:', await TripModel.countDocuments());
await mongoose.disconnect();
