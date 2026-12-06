/**
 * /film?scene=today|alert|waiting|ask|close — isolated film-capture mode.
 * Renders one deterministic scene per URL at a fixed 1920×1080 stage for
 * launch-film capture. Never linked from the app; production behaviour untouched.
 */
import { notFound } from "next/navigation";
import { FilmStage, type SceneId } from "./FilmStage";

const SCENES: SceneId[] = ["shell", "today", "review", "alert", "waiting", "people", "tidy", "ask", "close", "bridge", "bridge2"];

export default async function FilmPage({ searchParams }: { searchParams: Promise<{ scene?: string; portrait?: string }> }) {
  // Capture tooling (fixture data only) — still product UI, so a production
  // build 404s it; the invite gate covers the real app at /.
  if (process.env.NODE_ENV === "production") notFound();
  const { scene, portrait } = await searchParams;
  const id = (SCENES as string[]).includes(scene ?? "") ? (scene as SceneId) : "today";
  return <FilmStage scene={id} portrait={portrait === "1"} />;
}
