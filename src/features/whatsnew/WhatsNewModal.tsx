import React, { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { X, Sparkles, Mic, BarChart3, History } from 'lucide-react';

// Bump this string whenever there's new content worth announcing. Anyone whose
// stored value doesn't match sees the modal once, then it's marked as read.
// Kept as a content id (not the app version) so a release with nothing
// user-facing to say doesn't have to trigger the popup.
// Bumping this shows the modal once more to everyone who has already dismissed
// it. Earned here: the nectar index now returns DIFFERENT NUMBERS than it did
// yesterday — winter reads zero and "normal" is a five-year average — and a
// reading that changes under someone without explanation is worse than no
// reading at all.
// 2026-10 (1.5.35): the bloom section is new, and the nectar heat gate change (base 32F) moves spring
// numbers again, so everyone sees this once more.
// 2026-10 (1.5.36): Hands-free inspection (beta), the autumn correction to the nectar index
// (numbers change again, so it needs explaining), and 30 photos per inspection.
// 2026-12 (1.5.39): the nectar "normal" line is a three-year average again by default, with a
// 3/5 toggle. The difference and season-to-date numbers change with it, so it needs explaining.
export const WHATS_NEW_VERSION = '2026-12-baseline';
const SEEN_KEY = 'beek_whats_new_seen';

// One-time "What's New" modal. Self-managing: on mount it checks localStorage
// and shows itself once per WHATS_NEW_VERSION. Mounted globally for signed-in
// users, so it appears over the dashboard on first load after an update.
export const WhatsNewModal: React.FC = () => {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    try {
      if (localStorage.getItem(SEEN_KEY) !== WHATS_NEW_VERSION) {
        setOpen(true);
      }
    } catch {
      // localStorage unavailable (e.g. private mode) — just skip the modal.
    }
  }, []);

  const dismiss = () => {
    try {
      localStorage.setItem(SEEN_KEY, WHATS_NEW_VERSION);
    } catch {
      // Ignore — worst case the modal shows again next load.
    }
    setOpen(false);
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-[fade-in_var(--dur-base)_var(--ease-soft)]"
      onClick={dismiss}
    >
      <div
        className="bg-[var(--color-input-bg)] text-[var(--color-text)] rounded-3xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-hidden flex flex-col animate-[sheet-in_var(--dur-slow)_var(--ease-soft)] sm:zoom-in-95 duration-300 border border-[var(--color-card-border)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-5 bg-[var(--color-input-bg)] border-b border-[var(--color-card-border)]">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-[var(--color-primary)]/15 flex items-center justify-center text-[var(--color-primary)]">
              <Sparkles size={22} />
            </div>
            <div>
              <h3 className="text-xl font-black text-[var(--color-text)]">What's New</h3>
              <p className="text-xs text-[var(--color-text-muted)] font-bold uppercase tracking-wider mt-0.5">
                A few things you may have missed
              </p>
            </div>
          </div>
          <button
            onClick={dismiss}
            aria-label="Close"
            className="p-2 rounded-full text-[var(--color-text-muted)] hover:bg-[var(--color-bg-raised)] transition-colors active:scale-95"
          >
            <X size={24} />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto space-y-4 text-sm custom-scrollbar">
          <Feature
            icon={<BarChart3 size={20} />}
            accent
            eyebrow="New · Nectar"
            title="Choose a 3- or 5-year normal"
            body="The blue 'normal' line on the Nectar chart is now the average of the last three years instead of five, so it follows recent seasons more closely instead of smoothing them away. Your difference and season-to-date numbers change with it. Prefer five? Tap '3-yr avg' at the top of the Nectar screen and pick '5-yr avg'; the app remembers your choice."
          />
          <Feature
            icon={<History size={20} />}
            title="Past seasons open in seconds"
            body="Looking back at an earlier season with the season picker takes the usual half a minute the first time, then a few seconds from then on: the satellite and weather readings for that season are kept, since they never change."
          />
          <Feature
            icon={<Mic size={20} />}
            eyebrow="Beta"
            title="Hands-free inspections"
            body="Set your phone on the hive and just talk. Open a hive, go to Inspections and tap Hands-free Inspection. Everything you say is written down as you go, and when you tap Finish the AI writes a short summary and a to-do list for you to check before saving. Tell us what works and what doesn't."
          />
          {/* Testers on the packaged Android build. Hidden on web/PWA, which
              updates itself on every visit.

              Worded firmly on purpose. The installed app can lag the website by
              weeks — the features described above may simply not exist in the
              build someone is holding — and nothing else in the app tells them
              so. Ron hit exactly this on 2026-08-31: a phone running a build a
              month old, with the same version number showing as the site. */}
          {Capacitor.isNativePlatform() && (
            <div className="rounded-2xl border-2 border-[var(--color-primary)] bg-[var(--color-primary)]/10 p-4">
              <p className="text-sm font-black text-[var(--color-text)]">
                📱 Check for an update before you rely on this
              </p>
              <p className="mt-1.5 text-xs font-bold leading-relaxed text-[var(--color-text-muted)]">
                The features above may not be in the version on your phone yet. The website
                updates itself; the app does not. Open <strong>Google Play → Beekeeper</strong> and
                tap <strong>Update</strong> if it's offered, and turn on auto-updates so you stay
                current without thinking about it.
              </p>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 bg-[var(--color-input-bg)] border-t border-[var(--color-card-border)] flex justify-end">
          <button
            onClick={dismiss}
            className="px-8 py-3 btn-honey rounded-xl font-black active:scale-95"
          >
            Got it!
          </button>
        </div>
      </div>
    </div>
  );
};

function Feature({ icon, title, body, accent, eyebrow }: {
  icon: React.ReactNode;
  title: string;
  body: string;
  /** One entry per release may carry the accent — the thing to do, not just read. */
  accent?: boolean;
  eyebrow?: string;
}) {
  return (
    <div className={`flex gap-4 rounded-2xl p-4 ${accent
      ? 'border-2 border-[var(--color-primary)] bg-[var(--color-primary)]/10'
      : 'border border-[var(--color-card-border)] bg-[var(--color-bg-raised)]'}`}>
      <div className={`shrink-0 w-11 h-11 rounded-2xl flex items-center justify-center gap-0.5 ${accent
        ? 'bg-[var(--color-primary)] text-white'
        : 'bg-[var(--color-primary)]/15 text-[var(--color-primary)]'}`}>
        {icon}
      </div>
      <div>
        {eyebrow && (
          <p className="text-[10px] uppercase font-black tracking-wider text-[var(--color-primary-ink)] mb-1">
            {eyebrow}
          </p>
        )}
        <h4 className="font-black text-[var(--color-text)] mb-1">{title}</h4>
        <p className="text-xs text-[var(--color-text-muted)] font-medium leading-relaxed">{body}</p>
      </div>
    </div>
  );
}
