export function sanitizePhoneNumber(phoneNumber) {
    // Remove any non-numeric characters from the phone number
    if(!phoneNumber) return null;
    const sanitized = String(phoneNumber).replace(/\D/g, '');

    if (sanitized.length > 12) throw Error('Invalid phone number format');

    // Check for common prefixes and remove them
    if (sanitized.startsWith('09')) {
        return sanitized.slice(1); // Remove the '09' prefix
    } else if (sanitized.startsWith('639')) {
        return sanitized.slice(2); // Remove the '639' prefix
    } else if (sanitized.startsWith('+639')) {
        return sanitized.slice(3); // Remove the '+639' prefix
    } else if (sanitized.length === 10) {
        return sanitized; // Already a 10-digit number
    } else {
        return sanitized
    }
    // If the number is not in a valid format, return null or throw an error
}


export const now = () => Date.now();
export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}
export function fullName(c) {
  if (!c) return 'Customer';
  return [c.first_name, c.last_name].filter(Boolean).join(' ') || 'Customer';
}