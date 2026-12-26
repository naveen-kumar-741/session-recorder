import type { CaptureMode } from '../types/session';

export interface RecordingChoice {
  mode: CaptureMode;
  selectArea: boolean;
}

export const DEFAULT_CHOICE: RecordingChoice = { mode: 'tab', selectArea: false };

function Choice<T>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label}>
      <div className="text-xs font-medium text-slate-700 mb-1">{label}</div>
      <div className="grid grid-cols-2 gap-1 bg-slate-100 rounded-md p-1">
        {options.map((option) => (
          <button
            key={option.label}
            aria-pressed={option.value === value}
            onClick={() => onChange(option.value)}
            className={`px-2 py-1.5 text-xs font-medium rounded cursor-pointer ${
              option.value === value ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function RecordingOptions({
  value,
  onChange,
}: {
  value: RecordingChoice;
  onChange: (value: RecordingChoice) => void;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      <Choice
        label="Record"
        options={[
          { value: 'tab', label: 'One tab' },
          { value: 'active-tab', label: 'Active tab' },
        ]}
        value={value.mode}
        onChange={(mode: CaptureMode) => onChange({ ...value, mode })}
      />
      <Choice
        label="Area"
        options={[
          { value: false, label: 'Whole page' },
          { value: true, label: 'Select area' },
        ]}
        value={value.selectArea}
        onChange={(selectArea) => onChange({ ...value, selectArea })}
      />
      {value.mode === 'active-tab' && (
        <p className="text-[11px] text-slate-500">
          The recording follows you when you switch tabs. Sound is only recorded from tabs where you have clicked the
          Session Recorder icon.
        </p>
      )}
    </div>
  );
}
