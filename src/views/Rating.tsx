import { useSyncExternalStore } from "react";
import { clearVideoRating, rateVideo, useStore } from "../lib/store";
import type { LlmJudgment, Video } from "../lib/types";
import { Sheet, span, toast } from "./ui";

const SCORES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

export function scoreTone(score: number): "high" | "mid" | "low" {
  if (score >= 8) return "high";
  if (score >= 5) return "mid";
  return "low";
}

/** Ten buttons. Tapping one saves it; tapping it again clears it. */
function ScoreGrid({ video, judgment, onDone }: { video: Video; judgment?: LlmJudgment; onDone?: () => void }) {
  const score = useStore((s) => s.ratings[video.id]?.score);
  const pick = (n: number) => {
    if (n === score) clearVideoRating(video.id);
    else rateVideo(video, n, judgment);
    toast(n === score ? "Rating removed" : `Rated ${n}/10`);
    onDone?.();
  };
  return (
    <div className="rating-grid" role="group" aria-label="Rate this video from 1 to 10">
      {SCORES.map((n) => (
        <button key={n} aria-pressed={score === n} className={`rating-btn press tone-${scoreTone(n)}${score === n ? " on" : ""}`} onClick={() => pick(n)}>
          {n}
        </button>
      ))}
    </div>
  );
}

/** The 1–10 row inside the player. */
export function InlineRating({ video, judgment }: { video: Video; judgment?: LlmJudgment }) {
  const score = useStore((s) => s.ratings[video.id]?.score);
  return (
    <section className="player-rating" data-nodrag>
      <h3>{score ? `You rated this ${score}/10` : "Worth your time?"}</h3>
      <ScoreGrid video={video} judgment={judgment} />
    </section>
  );
}

// ---------- one rating sheet for the whole app ----------

type RatingRequest = { video: Video; judgment?: LlmJudgment } | null;
let request: RatingRequest = null;
const listeners = new Set<() => void>();
const setRequest = (next: RatingRequest) => {
  request = next;
  listeners.forEach((l) => l());
};

export function openRatingSheet(video: Video, judgment?: LlmJudgment): void {
  setRequest({ video, judgment });
}

export function RatingHost() {
  const open = useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => request);
  if (!open) return null;
  const { video, judgment } = open;
  const close = () => setRequest(null);
  return (
    <Sheet onClose={close} label={`Rate ${video.title}`} className="rating-sheet">
      <div className="actions-head">
        <div className="actions-title">{video.title}</div>
        <div className="actions-subtitle">{[video.channel, video.seconds && span(video.seconds)].filter(Boolean).join(" · ")}</div>
        {judgment && <p className="rating-ai-why">AI gave it {judgment.score}/10. {judgment.reason}</p>}
      </div>
      <div className="page">
        <ScoreGrid video={video} judgment={judgment} onDone={close} />
        <div className="rating-ends" aria-hidden="true"><span>Waste of time</span><span>Must watch</span></div>
      </div>
    </Sheet>
  );
}
