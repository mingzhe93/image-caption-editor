import { useSyncExternalStore } from 'react';
import { captionStyles, styleStore } from './captionStyles';

export const useCaptionStyle = () =>
  useSyncExternalStore(styleStore.subscribe, styleStore.getSnapshot, styleStore.getServerSnapshot);

// One setting shared by single captions, folder runs and the test request.
export default function StylePicker({ className = '', onChange }) {
  const style = useCaptionStyle();
  return (
    <select
      aria-label="Caption style"
      title={`Caption style: ${captionStyles[style].hint}`}
      value={style}
      onChange={(e) => {
        styleStore.set(e.target.value);
        onChange?.();
      }}
      className={`px-2 py-2 rounded-lg bg-gray-700 border border-gray-600 text-sm text-gray-100 ${className}`}
    >
      {Object.entries(captionStyles).map(([name, { label }]) => (
        <option key={name} value={name}>
          {label}
        </option>
      ))}
    </select>
  );
}
