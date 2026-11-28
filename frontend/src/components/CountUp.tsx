import { useRef, useState } from "react";
import { MOTION_OK, gsap, useGSAP } from "../lib/gsap";
import { num } from "../lib/format";

/** Tweens from the previous value to the new one whenever `value` changes. */
export function CountUp({ value, digits = 2, from = 0, duration = 1.4 }: { value: number; digits?: number; from?: number; duration?: number }) {
  const [shown, setShown] = useState(from);
  const last = useRef(from);
  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        const o = { v: last.current };
        gsap.to(o, {
          v: value,
          duration,
          ease: "expo.out",
          onUpdate: () => setShown(o.v),
          onComplete: () => {
            last.current = value;
          },
        });
      });
      mm.add("(prefers-reduced-motion: reduce)", () => {
        setShown(value);
        last.current = value;
      });
      return () => {
        last.current = value;
      };
    },
    { dependencies: [value] },
  );
  return <>{num(shown, digits)}</>;
}
