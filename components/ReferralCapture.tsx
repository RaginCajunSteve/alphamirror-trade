"use client";

import { useEffect } from "react";
import { captureReferralFromLocation } from "@/lib/referral";

/** Captures ?ref= on first touch into localStorage + a first-party cookie. Renders nothing. */
export function ReferralCapture() {
  useEffect(() => {
    captureReferralFromLocation();
  }, []);
  return null;
}
