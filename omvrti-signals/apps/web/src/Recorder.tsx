// Records a voice note with the microphone and sends it to the server.
import { useEffect, useRef, useState } from "react";
import { apiUpload } from "./api";
import { Icon } from "./icons";

const LIMIT = 120; // Seconds; the server refuses longer.

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

type Take = { audio: Blob; seconds: number };

export function Recorder({ signalId, onSaved }: { signalId: string; onSaved: () => void }) {
  const [state, setState] = useState<"idle" | "starting" | "recording" | "saving">("idle");
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState("");
  // Kept after a failed upload, so what was said is not lost.
  const [unsaved, setUnsaved] = useState<Take | null>(null);
  const stop = useRef<(save: boolean) => void>(() => {});
  const gone = useRef(false);

  // Leaving the screen, disconnecting or signing out turns the microphone off and drops the take.
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      stop.current(false);
    };
  }, []);

  async function send(take: Take) {
    setState("saving");
    try {
      await apiUpload(`/signals/${signalId}/recordings?seconds=${take.seconds}`, take.audio);
      setUnsaved(null);
      setError("");
      onSaved();
    } catch (e) {
      setUnsaved(take);
      setError(`Not saved: ${(e as Error).message}`);
    }
    setState("idle");
  }

  async function start() {
    setError("");
    setUnsaved(null);
    setState("starting");
    let stream: MediaStream | undefined;
    const release = () => stream?.getTracks().forEach((track) => track.stop());
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (gone.current) return release();
      const recorder = new MediaRecorder(stream, { audioBitsPerSecond: 32_000 });
      const parts: Blob[] = [];
      const startedAt = Date.now();
      const elapsed = () => Math.min(LIMIT, Math.max(1, Math.round((Date.now() - startedAt) / 1000)));
      let save = false;
      const timer = setInterval(() => {
        setSeconds(Math.floor((Date.now() - startedAt) / 1000));
        if (Date.now() - startedAt >= LIMIT * 1000) stop.current(true);
      }, 250);
      recorder.ondataavailable = (event) => parts.push(event.data);
      recorder.onstop = () => {
        clearInterval(timer);
        release();
        if (save) void send({ audio: new Blob(parts, { type: recorder.mimeType }), seconds: elapsed() });
        else if (!gone.current) setState("idle");
      };
      stop.current = (keep) => {
        save = keep;
        if (recorder.state !== "inactive") recorder.stop();
      };
      recorder.start();
      setSeconds(0);
      setState("recording");
    } catch {
      release();
      setError("The microphone is not available here. Allow it, or type the note instead.");
      setState("idle");
    }
  }

  return (
    <>
      {state === "recording" ? (
        <div className="row recording">
          <button className="danger" onClick={() => stop.current(true)}>Stop and save</button>
          <span role="timer">{clock(seconds)} of {clock(LIMIT)}</span>
          <button className="link" onClick={() => stop.current(false)}>Discard</button>
        </div>
      ) : (
        <button className="mic" onClick={start} disabled={state !== "idle"}>
          <Icon name="mic" size={20} /> {state === "saving" ? "Saving recording" : "Record a voice note"}
        </button>
      )}
      {error && <p className="error">{error}</p>}
      {unsaved && state === "idle" && <button className="quiet" onClick={() => send(unsaved)}>Try saving again</button>}
    </>
  );
}
