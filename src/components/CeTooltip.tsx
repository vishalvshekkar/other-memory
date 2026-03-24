import { createPortal } from "react-dom";

interface CeTooltipProps {
  system: "expanded" | "encyclopedia";
  position: { x: number; y: number } | null;
}

const CE_INFO = {
  expanded: {
    title: "Expanded Dune Calendar",
    color: "#1a6b8a",
    description:
      "From Brian Herbert & Kevin J. Anderson's novels. Anchors 11,200 BG to the 1960 CE launch of Pioneer 5, marking the start of humanity's space age.",
    formula: "CE = AG + 13,160",
    example: "Dune (10,191 AG) = 23,351 CE",
  },
  encyclopedia: {
    title: "Dune Encyclopedia Calendar",
    color: "#2a9d6e",
    description:
      "From Willis McNelly's 1984 reference work, compiled with Frank Herbert's approval. Anchors 16,200 BG to the year 0 CE.",
    formula: "CE = AG + 16,200",
    example: "Dune (10,191 AG) = 26,391 CE",
  },
};

export function CeTooltip({ system, position }: CeTooltipProps) {
  if (!position) return null;

  const info = CE_INFO[system];
  const x = Math.min(position.x + 12, window.innerWidth - 340);
  const y = Math.min(position.y - 10, window.innerHeight - 200);

  return createPortal(
    <div
      className="fixed z-50 pointer-events-none"
      style={{ left: x, top: y }}
    >
      <div className="bg-[#1a1a25] border border-white/10 rounded-lg px-3 py-2.5 shadow-xl max-w-[320px]">
        <h3
          className="text-xs font-medium leading-tight"
          style={{ color: info.color }}
        >
          {info.title}
        </h3>
        <p className="text-[11px] text-[#8a8070] mt-1.5 leading-relaxed">
          {info.description}
        </p>
        <div className="mt-2 flex flex-col gap-0.5">
          <span className="text-[10px] text-[#5a5548] font-mono">
            {info.formula}
          </span>
          <span className="text-[10px] text-[#5a5548]">
            {info.example}
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
