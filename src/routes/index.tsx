import { createFileRoute } from "@tanstack/react-router";
import { BlockAR } from "@/components/blockar/BlockAR";

export const Route = createFileRoute("/")({
  ssr: false,
  head: () => ({
    meta: [
      { title: "BlockAR — 3D Voxel Builder in AR" },
      { name: "description", content: "Build 3D voxel structures on real-world surfaces with your phone camera. Tap, drag and snap 10 cm blocks." },
      { property: "og:title", content: "BlockAR — 3D Voxel Builder in AR" },
      { property: "og:description", content: "Build 3D voxel structures on real-world surfaces with your phone camera." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  pendingComponent: () => (
    <div style={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, background: "#0b1020", color: "#fff", fontFamily: "system-ui, sans-serif", textAlign: "center", padding: 24 }}>
      <div style={{ fontSize: 32, fontWeight: 800 }}>BlockAR Studio</div>
      <div style={{ opacity: 0.8 }}>▶ Start AR · 🎮 Play Simulator · 🎢 Ride · 🚗 Drive</div>
      <div style={{ fontSize: 12, opacity: 0.7 }}>Depth: OFF · Loading…</div>
    </div>
  ),
  component: BlockAR,
});
