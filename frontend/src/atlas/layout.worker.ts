import { placeNodes } from './force';

self.onmessage = ({ data }: MessageEvent<Parameters<typeof placeNodes>>) => {
  const slots = placeNodes(...data), frames = data[7];
  self.postMessage({ slots, origin: data[5], frames }, { transfer: frames?.map((f) => f.buffer) });
};
