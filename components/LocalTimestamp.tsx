"use client";

import { useEffect, useState } from "react";

function formatUtcLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toLocaleString("en-US", { timeZone: "UTC" })} UTC`;
}

/**
 * Renders an ISO timestamp in the viewer's local timezone after mount.
 * SSR and the first client render use a labeled UTC string so hydration stays stable.
 */
export function LocalTimestamp({ iso }: { iso: string }) {
  const [label, setLabel] = useState(() => formatUtcLabel(iso));

  useEffect(() => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      setLabel(iso);
      return;
    }
    setLabel(date.toLocaleString());
  }, [iso]);

  return <time dateTime={iso}>{label}</time>;
}
