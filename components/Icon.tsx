/**
 * The quiet 1.3px line-icon system (SOW F12). One visual language: 15×15 box,
 * round caps/joins, stroke inherits currentColor so icons ride the gray ramp
 * with the text they label. No emoji, no filled glyphs except the spark.
 */

export type IconName =
  | "chat" | "plus" | "inbox" | "ship" | "brief" | "calc" | "anchor"
  | "mail" | "wa" | "send" | "doc" | "tag" | "link" | "shield" | "spark"
  | "clock" | "scale" | "flag" | "chev" | "check" | "x" | "search";

const P: Record<IconName, React.ReactNode> = {
  chat: <path d="M2.4 3.6h10.2v7.1H6.2L3.3 12.9v-2.2H2.4z" />,
  plus: <path d="M7.5 3v9M3 7.5h9" />,
  inbox: <><path d="M2 8.6h3.2l1 1.8h3.6l1-1.8H14" /><path d="M3.4 3.3h8.2l2.4 5.3v3.6H1V8.6z" /></>,
  ship: <path d="M2 10h11l-1.5 3h-8L2 10zm5.5-7v7M4 5.5h7" />,
  brief: <><rect x="2.2" y="4.3" width="10.6" height="8" rx="1.6" /><path d="M5.6 4.3V3.1h3.8v1.2" /></>,
  calc: <><rect x="2.5" y="2" width="10" height="11" rx="2" /><path d="M5 5h5M5 8h2M8.5 8h1.5M5 10.5h2" /></>,
  anchor: <><circle cx="7.5" cy="3" r="1.4" /><path d="M7.5 4.4v8.1M3.3 9.3c.2 2.1 2 3.2 4.2 3.2s4-1.1 4.2-3.2M5.5 6.7h4" /></>,
  mail: <><rect x="1.8" y="3.6" width="11.4" height="7.8" rx="1.4" /><path d="M2.2 4.4l5.3 3.7 5.3-3.7" /></>,
  wa: <path d="M2.6 12.4l.8-2.7a4.9 4.9 0 1 1 1.9 1.8zM5.6 5.9c.5 1.9 1.6 3 3.5 3.5" />,
  send: <path d="M13 2L6.6 8.4M13 2L9 13.2 6.6 8.4 1.8 6z" />,
  doc: <path d="M4 2h5l3 3v8H4V2zM9 2v3h3M6 8h4M6 10.5h4" />,
  tag: <><path d="M2.4 2.4h4.3l5.9 5.9-4.3 4.3-5.9-5.9z" /><circle cx="4.9" cy="4.9" r="0.9" /></>,
  link: <path d="M6.2 8.8a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-.9.9M8.8 6.2a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l.9-.9" />,
  shield: <><path d="M7.5 1.8l4.5 1.6v3.1c0 3-1.9 5-4.5 6.2C4.9 11.5 3 9.5 3 6.5V3.4l4.5-1.6z" /><path d="M5.7 7.3l1.3 1.3 2.4-2.7" /></>,
  spark: <path d="M7.5 1.8L9 6l4.2 1.5L9 9l-1.5 4.2L6 9 1.8 7.5 6 6l1.5-4.2z" fill="currentColor" stroke="none" />,
  clock: <><circle cx="7.5" cy="7.5" r="5.5" /><path d="M7.5 4.5v3l2 2" /></>,
  scale: <path d="M7.5 2.5v10M4.2 12.5h6.6M3 5l4.5-1.6L12 5M3 5L1.6 8.2a2.1 2.1 0 0 0 4.1 0L4.4 5M12 5l-1.4 3.2a2.1 2.1 0 0 0 4.1 0L13.4 5" />,
  flag: <path d="M3.4 13V2.4h7.2l-1.4 2.6 1.4 2.6H3.4" />,
  chev: <path d="M5.4 3.4l4.3 4.1-4.3 4.1" />,
  check: <path d="M3 7.9l3.1 3L12 4.4" />,
  x: <path d="M3.8 3.8l7.4 7.4M11.2 3.8l-7.4 7.4" />,
  search: <><circle cx="6.8" cy="6.8" r="4.2" /><path d="M9.9 9.9l2.7 2.7" /></>,
};

export function Icon({ name, className = "", label }: { name: IconName; className?: string; label?: string }) {
  return (
    <svg
      className={`ic ${className}`.trim()}
      viewBox="0 0 15 15"
      role={label ? "img" : "presentation"}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {P[name]}
    </svg>
  );
}
