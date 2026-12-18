export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_UTF8_BYTES = 72;
export const SPECIAL_CHARACTERS = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";

const SPECIAL_CHARACTER_SET = new Set(SPECIAL_CHARACTERS);
const textEncoder = new TextEncoder();

export interface PasswordRuleStatus {
  hasMinLength: boolean;
  withinByteLimit: boolean;
  hasUppercase: boolean;
  hasLowercase: boolean;
  hasSpecial: boolean;
  notEqualToUsername: boolean;
}

/**
 * Evaluates all six registration password rules identically to the backend policy.
 */
export function evaluatePasswordRules(password: string, username: string): PasswordRuleStatus {
  return {
    hasMinLength: password.length >= MIN_PASSWORD_LENGTH,
    withinByteLimit: textEncoder.encode(password).length <= MAX_PASSWORD_UTF8_BYTES,
    hasUppercase: /[A-Z]/.test(password),
    hasLowercase: /[a-z]/.test(password),
    hasSpecial: Array.from(password).some((ch) => SPECIAL_CHARACTER_SET.has(ch)),
    notEqualToUsername:
      password.length > 0 &&
      (username.length === 0 || password.toLowerCase() !== username.toLowerCase()),
  };
}

/**
 * Returns the first unmet password rule error message, or undefined when valid.
 */
export function getFirstPasswordError(password: string, username: string): string | undefined {
  const status = evaluatePasswordRules(password, username);
  if (!status.hasMinLength) {
    return "Password must be at least 10 characters.";
  }
  if (!status.withinByteLimit) {
    return "Password is too long (72 bytes maximum)";
  }
  if (!status.hasUppercase) {
    return "Password must contain an uppercase letter";
  }
  if (!status.hasLowercase) {
    return "Password must contain a lowercase letter";
  }
  if (!status.hasSpecial) {
    return "Password must contain a special character";
  }
  if (!status.notEqualToUsername) {
    return "Password cannot be equal to username";
  }
  return undefined;
}
