// The eight sources feeding one place. A connected source is lit and its line moves.
import { Icon, LOOKS } from "./icons";

const ROWS = [26, 78, 130, 182];

export function SignalMap({ lit, label, children }: { lit: (id: string) => boolean; label: string; children?: React.ReactNode }) {
  return (
    <div className="map" role="img" aria-label={label}>
      <svg viewBox="0 0 360 208" aria-hidden="true">
        {Object.entries(LOOKS).map(([id, look], index) => {
          const left = index < 4;
          const y = ROWS[index % 4];
          const x = left ? 82 : 278;
          const path = left ? `M97 ${y}C132 ${y} 118 104 146 104` : `M263 ${y}C228 ${y} 242 104 214 104`;
          return (
            <g key={id} className={`node tone-${look.tone}${lit(id) ? " lit" : ""}`}>
              <path className="wire" d={path} />
              {lit(id) && <path className="flow" d={path} />}
              <circle cx={x} cy={y} r="16" />
              <g transform={`translate(${x - 10} ${y - 10})`}>
                <Icon name={look.icon} size={20} />
              </g>
              <text x={left ? 60 : 300} y={y + 4} textAnchor={left ? "end" : "start"}>{look.short}</text>
            </g>
          );
        })}
        <circle className="halo" cx="180" cy="104" r="44" />
        <circle className="hub" cx="180" cy="104" r="34" />
      </svg>
      <div className="hub-text">{children}</div>
    </div>
  );
}
