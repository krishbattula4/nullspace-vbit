export interface LogoProps {
  size?: number;
  showWordmark?: boolean;
  className?: string;
}

export function Logo({ size = 24, showWordmark = false, className = "" }: LogoProps) {
  const mark = (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      fill="currentColor"
      role="img"
      aria-label="Nullspace"
      className="logo-mark"
    >
      <path
        fillRule="evenodd"
        d="M50 6a44 44 0 1 0 0 88a44 44 0 1 0 0-88ZM35 75L65 75L58 47A10 10 0 1 0 42 47Z"
      />
    </svg>
  );

  if (!showWordmark) {
    return className ? <span className={`logo ${className}`}>{mark}</span> : mark;
  }

  return (
    <span className={`logo${className ? ` ${className}` : ""}`}>
      {mark}
      <span className="logo-wordmark" aria-hidden="true">
        nullspace
      </span>
    </span>
  );
}
