import { z } from "zod";

/** The signed-in user's identity, as surfaces display it. */
export const UserProfileSchema = z.object({
  firstName: z.string(),
  fullName: z.string(),
  initials: z.string().max(3),
});
export type UserProfile = z.infer<typeof UserProfileSchema>;
