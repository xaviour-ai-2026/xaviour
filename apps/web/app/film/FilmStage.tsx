/**
 * The 1920×1080 film stage: forces motion on (capture machines often run with
 * OS reduced-motion), hides cursor/scrollbars via film.css, mounts the scene
 * only after hydration so every animation starts from frame zero.
 */
"use client";

import { createContext, useContext, useEffect, useState } from "react";
import "./film.css";
import { SceneBridge } from "./SceneBridge";
import { SceneBridge2 } from "./SceneBridge2";
import { SceneReview } from "./SceneReview";
import { SceneShell } from "./SceneShell";
import { ScenePeople } from "./ScenePeople";
import { SceneTidy } from "./SceneTidy";
import { SceneToday } from "./SceneToday";
import { SceneAlert } from "./SceneAlert";
import { SceneWaiting } from "./SceneWaiting";
import { SceneAsk } from "./SceneAsk";
import { SceneClose } from "./SceneClose";

export type SceneId = "shell" | "today" | "review" | "alert" | "waiting" | "people" | "tidy" | "ask" | "close" | "bridge" | "bridge2";

const DARK: SceneId[] = ["close", "bridge", "bridge2"];

/** Portrait (9:16) recomposition flag — scenes reposition, never squeeze. */
const PortraitContext = createContext(false);
export function usePortrait(): boolean {
  return useContext(PortraitContext);
}

export function FilmStage({ scene, portrait = false }: { scene: SceneId; portrait?: boolean }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    document.documentElement.classList.add("force-motion");
    // One clean frame before the scene clock starts — deterministic entrances.
    const raf = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <PortraitContext.Provider value={portrait}>
    <div className={`film-stage ${portrait ? "film-portrait" : ""} ${DARK.includes(scene) ? "film-dark" : "film-light"}`} data-scene={scene} data-film-ready={ready || undefined}>
      {!DARK.includes(scene) && <div className="film-wash" />}
      <div className="grain" />
      {ready && scene === "bridge" && <SceneBridge />}
      {ready && scene === "bridge2" && <SceneBridge2 />}
      {ready && scene === "shell" && <SceneShell />}
      {ready && scene === "review" && <SceneReview />}
      {ready && scene === "people" && <ScenePeople />}
      {ready && scene === "tidy" && <SceneTidy />}
      {ready && scene === "today" && <SceneToday />}
      {ready && scene === "alert" && <SceneAlert />}
      {ready && scene === "waiting" && <SceneWaiting />}
      {ready && scene === "ask" && <SceneAsk />}
      {ready && scene === "close" && <SceneClose />}
    </div>
    </PortraitContext.Provider>
  );
}
