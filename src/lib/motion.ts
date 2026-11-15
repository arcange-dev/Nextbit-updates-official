import { useEffect } from "react";

// Site-wide motion engine — scroll reveals with a tasteful stagger.
// Rules taken from the animate / emil-design-eng / choreograph skills:
//  - entrance motion only for content seen occasionally, never for frequent or keyboard surfaces
//  - short distance (12-16px), <=280ms, strong ease-out
//  - staggered siblings share one entrance, capped so long lists never feel slow
//  - dense admin tables, dialogs, header and footer stay still
//  - fully disabled under prefers-reduced-motion
const STAGGER = 45;
const MAX_STAGGER = 8;
const MAX_TAGGED = 400;

export function initSiteMotion() {
  if (typeof window === "undefined") return () => {};
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (reduce.matches || !("IntersectionObserver" in window)) return () => {};

  const seen = new WeakSet<Element>();
  let tagged = 0;

  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target as HTMLElement;
        io.unobserve(el);
        el.classList.add("is-in");
        window.setTimeout(() => {
          el.classList.remove("reveal", "reveal-card");
          el.style.removeProperty("--reveal-delay");
        }, 1000);
      }
    },
    { rootMargin: "0px 0px -10% 0px", threshold: 0.06 }
  );

  const skip = (el: HTMLElement) =>
    !!el.closest(".admin-shell, [role='dialog'], [data-no-reveal], header, footer, .toast-host, .back-bar");

  // Never animate behind the first-load welcome screen: it would play unseen.
  const booting = () => !!document.querySelector('[aria-label="Welcome to NextBit Updates"]');

  function tag(el: HTMLElement | null, index = 0, card = false) {
    if (!el || tagged > MAX_TAGGED || seen.has(el) || skip(el)) return;
    if (el.classList.contains("is-in")) return;
    const rect = el.getBoundingClientRect();
    if (rect.height < 24) return;
    seen.add(el);
    tagged += 1;
    el.classList.add("reveal");
    if (card) el.classList.add("reveal-card");
    if (index > 1) el.style.setProperty("--reveal-delay", `${Math.min((index - 1) * STAGGER, MAX_STAGGER * STAGGER)}ms`);

    if (rect.top < window.innerHeight * 0.94 && rect.bottom > 0) {
      // Already on screen: still animate, one frame hidden then the transition runs,
      // so content above the fold enters instead of snapping in unseen.
      const start = 90 + Math.min(index, MAX_STAGGER) * STAGGER;
      window.setTimeout(() => {
        el.classList.add("is-in");
        window.setTimeout(() => {
          el.classList.remove("reveal", "reveal-card");
          el.style.removeProperty("--reveal-delay");
        }, 900);
      }, start);
      return;
    }
    io.observe(el);
  }

  function scan() {
    if (booting()) return;
    document.querySelectorAll<HTMLElement>("section").forEach((s) => tag(s, 0));
    document.querySelectorAll<HTMLElement>(".glass-card").forEach((card) => {
      const parent = card.parentElement;
      const index = parent ? Array.from(parent.children).indexOf(card) : 0;
      tag(card, index, true);
    });
    document.querySelectorAll<HTMLElement>("[data-reveal]").forEach((el) => tag(el, 0));
  }

  scan();

  let timer = 0;
  const mo = new MutationObserver(() => {
    window.clearTimeout(timer);
    timer = window.setTimeout(scan, 120);
  });
  mo.observe(document.body, { childList: true, subtree: true });

  return () => {
    io.disconnect();
    mo.disconnect();
    window.clearTimeout(timer);
  };
}

// Mount once at the app root: reveals every section and card as it scrolls in.
export function useSiteMotion() {
  useEffect(() => initSiteMotion(), []);
}
