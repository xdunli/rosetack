import { s } from 'rosetack/content';

// Opt-in per collection: validated at build time, inferred into
// src/.rosetack/content.ts so page scripts see the fields without an import.
export default s.object({
  title: s.string(),
  date: s.string().optional(),
  tags: s.array(s.string()).default([]),
  summary: s.string().optional(),
});
