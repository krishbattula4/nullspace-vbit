"""Server-side password policy validation for account registration."""

MIN_PASSWORD_LENGTH = 10
MAX_PASSWORD_UTF8_BYTES = 72
SPECIAL_CHARACTERS = r"""!"#$%&'()*+,-./:;<=>?@[\]^_`{|}~"""
_SPECIAL_CHARACTER_SET = frozenset(SPECIAL_CHARACTERS)


def check_password_policy(password: str, username: str = "") -> list[str]:
    """Return a list of unmet password policy messages (empty list when valid)."""
    errors: list[str] = []
    if len(password) < MIN_PASSWORD_LENGTH:
        errors.append("Password must be at least 10 characters")
    if len(password.encode("utf-8")) > MAX_PASSWORD_UTF8_BYTES:
        errors.append("Password must not exceed 72 UTF-8 bytes")
    if not any("A" <= ch <= "Z" for ch in password):
        errors.append("Password must contain an uppercase letter")
    if not any("a" <= ch <= "z" for ch in password):
        errors.append("Password must contain a lowercase letter")
    if not any(ch in _SPECIAL_CHARACTER_SET for ch in password):
        errors.append("Password must contain a special character")
    if username and password.lower() == username.lower():
        errors.append("Password cannot be equal to username")
    return errors
