import { createContext, useContext, useEffect, useRef, useState } from "react";
import {
  createWebDictationController,
  type WebDictationController,
  type WebDictationFailure,
  type WebDictationState,
} from "../../../../../../shared/dictation/web-dictation";
import Icon from "../../app/Icon";
import { nativePlatform } from "../../lib/native-platform";
import type { Language } from "../../lib/l10n";
import { dt, type DictationText } from "./dictation-copy";

export const SpeechContext = createContext<{endpoint: string; token: string} | null>(null);

const WAVE_WEIGHTS = [0.55, 1, 0.7] as const;

const WEB_FAILURE_KEY: Record<WebDictationFailure, DictationText> = {
  microphoneDenied: "failedMicrophoneDenied",
  microphoneUnavailable: "failedMicrophoneUnavailable",
  network: "failedNetwork",
  signedOut: "failedSignedOut",
  recognition: "failedRecognition",
  noSpeech: "failedNoSpeech",
  quotaUsedUp: "quotaUsedUp",
  quotaDailyLimit: "quotaDailyLimit",
};

type ComposerDictationProps = {
  language: Language;
  disabled?: boolean;
  pending?: boolean;
  onFocusInput: () => void;
  onInsertText?: (text: string) => void;
};

function renderDictationButton({
  state,
  capturing,
  finishing,
  level,
  label,
  failureNotice,
  pending,
  isDisabled,
  onClick,
}: {
  state: "idle" | "recording" | "finishing";
  capturing: boolean;
  finishing: boolean;
  level: number;
  label: string;
  failureNotice: string | null;
  pending: boolean;
  isDisabled: boolean;
  onClick: () => void;
}) {
  return (
    <>
      {failureNotice && (
        <span className="composer-dictation__notice" role="status" title={failureNotice}>
          {failureNotice}
        </span>
      )}
      <button
        type="button"
        className="composer-dictation ctl ctl--icon paper-focus-text"
        data-state={state}
        data-pending={pending || undefined}
        aria-label={label}
        aria-pressed={capturing || undefined}
        title={failureNotice || label}
        disabled={isDisabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClick}
      >
        {capturing ? (
          <span className="composer-dictation__waves" aria-hidden="true">
            {WAVE_WEIGHTS.map((weight, index) => (
              <i key={index} style={{ height: `${Math.round(5 + level * weight * 11)}px` }} />
            ))}
          </span>
        ) : finishing ? (
          <span className="composer-dictation__dots" aria-hidden="true">•••</span>
        ) : (
          <Icon name="mic" size={15} />
        )}
      </button>
    </>
  );
}

export default function ComposerDictationButton({
  language,
  disabled = false,
  pending = false,
  onFocusInput,
  onInsertText,
}: ComposerDictationProps) {
  const [webState, setWebState] = useState<WebDictationState>({ phase: "idle", level: 0, failure: null });
  const controllerRef = useRef<WebDictationController | null>(null);
  const insertRef = useRef(onInsertText);
  const focusRef = useRef(onFocusInput);
  insertRef.current = onInsertText;
  focusRef.current = onFocusInput;

  const speech = useContext(SpeechContext);
  useEffect(() => {
    if (!speech) return;
    const controller = createWebDictationController({
      apiBase: speech.endpoint,
      surface: nativePlatform() === "win32" ? "windows_desktop" : "web_chat",
      getAccessToken: async () => speech.token,
      onStateChange: setWebState,
      onTranscript: (text) => {
        insertRef.current?.(text);
        focusRef.current();
      },
    });
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, [speech]);

  if (!speech || !onInsertText) return null;

  const capturing = webState.phase === "recording";
  const finishing = webState.phase === "finishing";
  const failureNotice = webState.phase === "failed" && webState.failure
    ? dt(WEB_FAILURE_KEY[webState.failure], language)
    : null;
  const label = capturing
    ? dt("stop", language)
    : finishing
      ? dt("finishing", language)
      : dt("sectionTitle", language);
  const isDisabled = disabled || finishing;
  const state = capturing ? "recording" : finishing ? "finishing" : "idle";

  const handleClick = () => {
    if (isDisabled) return;
    onFocusInput();
    void controllerRef.current?.toggle();
  };

  return renderDictationButton({
    state,
    capturing,
    finishing,
    level: webState.level,
    label,
    failureNotice,
    pending,
    isDisabled,
    onClick: handleClick,
  });
}
