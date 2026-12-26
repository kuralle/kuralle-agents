const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const day = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** The agent quotes these strings as they are, so it never formats or rounds an amount itself. */
export const formatRupees = (amount: number): string => rupees.format(amount);
export const formatDate = (isoDate: string): string => day.format(new Date(`${isoDate}T00:00:00Z`));
