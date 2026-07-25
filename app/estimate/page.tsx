import type { Metadata } from "next";
import Estimator from "./Estimator";

export const metadata: Metadata = {
  title: "Navore · Voyage Estimator",
  description: "Deterministic voyage & TC estimator — voyage-v2, desk-parity calculation chain S1–S13.",
};

export default function EstimatePage() {
  return <Estimator />;
}
