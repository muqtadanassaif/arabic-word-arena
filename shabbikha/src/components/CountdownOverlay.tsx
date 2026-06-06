import { useEffect, useState, useRef } from "react";
import { useSocket } from "../context/SocketContext";

function playBeep(ctx: AudioContext, freq: number, duration: number, volume = 0.4) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.type = "sine";
  osc.frequency.setValueAtTime(freq, ctx.currentTime);
  gain.gain.setValueAtTime(volume, ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);
  osc.start(ctx.currentTime);
  osc.stop(ctx.currentTime + duration);
}

export default function CountdownOverlay() {
  const { socket } = useSocket();
  const [count, setCount] = useState<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const getAudioCtx = () => {
    if (!audioCtxRef.current) {
      audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)();
    }
    return audioCtxRef.current;
  };

  useEffect(() => {
    if (!socket) return;

    const onCountdown = ({ seconds }: { seconds: number }) => {
      if (timerRef.current) clearInterval(timerRef.current);

      let remaining = seconds;
      setCount(remaining);

      const ctx = getAudioCtx();
      // Resume suspended context (browsers require user gesture first)
      if (ctx.state === "suspended") ctx.resume();
      playBeep(ctx, 440, 0.15); // beep on first number

      timerRef.current = setInterval(() => {
        remaining -= 1;
        if (remaining > 0) {
          setCount(remaining);
          const c = getAudioCtx();
          playBeep(c, 440, 0.15);
        } else {
          // "Go!" sound — higher pitch
          setCount(0);
          const c = getAudioCtx();
          playBeep(c, 880, 0.3, 0.6);
          clearInterval(timerRef.current!);
          setTimeout(() => setCount(null), 700);
        }
      }, 1000);
    };

    socket.on("countdown_started", onCountdown);
    return () => {
      socket.off("countdown_started", onCountdown);
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [socket]);

  if (count === null) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/90 backdrop-blur-sm animate-in fade-in duration-200">
      <div className="flex flex-col items-center gap-4 select-none">
        {count === 0 ? (
          <span
            key="go"
            className="text-8xl md:text-9xl font-black text-primary animate-in zoom-in-75 duration-200"
          >
            ابدأ!
          </span>
        ) : (
          <span
            key={count}
            className="text-[12rem] md:text-[16rem] font-black leading-none text-primary animate-in zoom-in-50 duration-300"
            style={{ lineHeight: 1 }}
          >
            {count}
          </span>
        )}
        <p className="text-xl font-bold text-muted-foreground tracking-widest">
          استعد للجولة
        </p>
      </div>
    </div>
  );
}
