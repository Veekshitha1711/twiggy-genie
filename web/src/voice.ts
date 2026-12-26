import { useCallback, useRef, useState } from "react";

/** Bonus: voice in (Web Speech API, en-IN so Hinglish works) and voice out (speechSynthesis). */
export function useVoice(onTranscript: (text: string) => void) {
  const Rec: any = typeof window !== "undefined" ? (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition : undefined;
  const [listening, setListening] = useState(false);
  const recRef = useRef<any>(null);

  const start = useCallback(() => {
    if (!Rec) return;
    const rec = new Rec();
    rec.lang = "en-IN";
    rec.interimResults = true;
    rec.continuous = false;
    rec.onresult = (e: any) => onTranscript(Array.from(e.results).map((r: any) => r[0].transcript).join(" "));
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    recRef.current = rec;
    rec.start();
    setListening(true);
  }, [Rec, onTranscript]);

  const stop = useCallback(() => { recRef.current?.stop(); setListening(false); }, []);

  const speak = useCallback((text: string) => {
    if (!("speechSynthesis" in window)) return;
    const clean = text.replace(/[*_`#|>-]/g, " ").replace(/₹/g, " rupees ").replace(/\s+/g, " ").slice(0, 600);
    const u = new SpeechSynthesisUtterance(clean);
    u.lang = "en-IN";
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(u);
  }, []);

  return { supported: !!Rec, listening, start, stop, speak };
}
