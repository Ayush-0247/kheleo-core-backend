/** Public label for an athlete. Never falls back to their email address or phone number. */
export function athleteDisplayName(athleteId: string, name?: string | null): string {
  return name?.trim() || `Athlete ${athleteId.slice(0, 8)}`;
}
