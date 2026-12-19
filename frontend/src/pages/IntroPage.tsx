import { useCallback, useEffect, useRef, useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { Logo } from "../components/Logo";
import { useAuth } from "../lib/AuthContext";
import {
  hasSeenIntroInSession,
  INTRO_DURATION_MS,
  INTRO_FADE_OUT_START_MS,
  INTRO_REDUCED_DURATION_MS,
  markIntroSeenInSession,
  prefersReducedMotion,
  resolveIntroDestination,
} from "../lib/introState";

export function IntroPage() {
  const { isAuthenticated, isLoading } = useAuth();
  const navigate = useNavigate();

  const [alreadySeen] = useState<boolean>(() => hasSeenIntroInSession());
  const [reducedMotion] = useState<boolean>(() => prefersReducedMotion());
  const [isFading, setIsFading] = useState(false);
  const [readyToLeave, setReadyToLeave] = useState(false);

  const destination = resolveIntroDestination(isAuthenticated);
  const destinationRef = useRef(destination);
  destinationRef.current = destination;
  const isLoadingRef = useRef(isLoading);
  isLoadingRef.current = isLoading;
  const hasNavigatedRef = useRef(false);

  const commitNavigation = useCallback(() => {
    if (hasNavigatedRef.current) return;
    hasNavigatedRef.current = true;
    markIntroSeenInSession();
    navigate(destinationRef.current, { replace: true });
  }, [navigate]);

  const triggerSkip = useCallback(() => {
    if (alreadySeen || hasNavigatedRef.current) return;
    setReadyToLeave(true);
    if (!isLoadingRef.current) {
      commitNavigation();
    }
  }, [alreadySeen, commitNavigation]);

  useEffect(() => {
    if (alreadySeen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key)) return;
      triggerSkip();
    };

    const handlePageHide = () => {
      markIntroSeenInSession();
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("pagehide", handlePageHide);

    const fadeTimer = reducedMotion
      ? undefined
      : window.setTimeout(() => {
          setIsFading(true);
        }, INTRO_FADE_OUT_START_MS);

    const doneTimer = window.setTimeout(
      () => {
        setReadyToLeave(true);
      },
      reducedMotion ? INTRO_REDUCED_DURATION_MS : INTRO_DURATION_MS,
    );

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("pagehide", handlePageHide);
      if (fadeTimer !== undefined) {
        window.clearTimeout(fadeTimer);
      }
      window.clearTimeout(doneTimer);
    };
  }, [alreadySeen, reducedMotion, triggerSkip]);

  useEffect(() => {
    if (alreadySeen) return;
    if (readyToLeave && !isLoading) {
      commitNavigation();
    }
  }, [alreadySeen, readyToLeave, isLoading, commitNavigation]);

  if (alreadySeen) {
    if (!isLoading) {
      return <Navigate to={destination} replace />;
    }
    return (
      <main
        className="intro-screen intro-screen--blank"
        aria-label="Nullspace"
        aria-busy="true"
      />
    );
  }

  const classNames = ["intro-screen"];
  if (!reducedMotion) {
    classNames.push("intro-animated");
  }
  if (!reducedMotion && isFading && !isLoading) {
    classNames.push("intro-fading");
  }

  return (
    <main
      className={classNames.join(" ")}
      aria-label="Nullspace"
      tabIndex={-1}
      onClick={triggerSkip}
      onTouchStart={triggerSkip}
    >
      <div className="intro-stage">
        <Logo size={88} className="intro-mark" />
        <h1 className="logo-wordmark intro-wordmark" aria-live="polite">
          nullspace
        </h1>
      </div>
    </main>
  );
}
