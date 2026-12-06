import { notFound } from "next/navigation";
import { DebugClient } from "./debug-client";

/** Dev-only route: a production build 404s it. */
export default function DebugDataPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <DebugClient />;
}
