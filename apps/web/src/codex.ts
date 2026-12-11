import {
  codexControlDescriptorFromInput, normalizeCodexControlAnswer,
} from '../../../packages/bridge/cc-bridge/src/engine/codex-control.js';

export { codexControlDescriptorFromInput, normalizeCodexControlAnswer };

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
const text = (value: unknown): string => typeof value === 'string' ? value : '';
type AddAction = (label: string, readAnswer: () => unknown) => void;

/** Render the native descriptor, retaining its offered values and validating
 * the answer with the same normalizer that will run on the computer. */
export function appendCodexControls(card: HTMLElement, input: unknown, addAction: AddAction): boolean {
  const control = codexControlDescriptorFromInput(input);
  if (!control) return false;
  const document = card.ownerDocument;
  const section = document.createElement('div');
  const actions: Array<[string, () => unknown]> = [];
  const add = (label: string, read: () => unknown) => actions.push([label, () => {
    const answer = normalizeCodexControlAnswer(control, read());
    if (!answer) throw new Error('Choose a valid answer for every requested field.');
    return answer;
  }]);
  const labelField = (label: string, field: HTMLElement, description = '') => {
    const wrapper = document.createElement('label');
    wrapper.append(document.createTextNode(label), field);
    section.append(wrapper);
    if (description) { const detail = document.createElement('p'); detail.textContent = description; section.append(detail); }
    field.setAttribute('aria-label', label);
  };
  const select = (label: string, choices: Array<{ label: string; value: string }>, description = '') => {
    const field = document.createElement('select');
    const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = 'Choose…'; field.append(placeholder);
    for (const choice of choices) {
      const option = document.createElement('option'); option.value = choice.value; option.textContent = choice.label; field.append(option);
    }
    labelField(label, field, description); return field;
  };

  switch (control.method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval': {
      const offered = Array.isArray(control.params.availableDecisions)
        ? control.params.availableDecisions : ['accept', 'acceptForSession', 'decline', 'cancel'];
      const labels: Record<string, string> = { accept: 'Allow once', acceptForSession: 'Allow for this session', decline: 'Deny', cancel: 'Cancel request' };
      for (const decision of offered) {
        // The caller provides a dedicated deny action. Never manufacture an
        // accept value when the server has advertised a narrower decision set.
        if (decision === 'decline' || decision === 'cancel') continue;
        if (!normalizeCodexControlAnswer(control, { decision })) continue;
        add(typeof decision === 'string' ? labels[decision] ?? `Choose ${decision}` : `Choose ${JSON.stringify(decision)}`, () => ({ decision }));
      }
      break;
    }
    case 'item/tool/requestUserInput': {
      const questions = control.params.questions;
      if (!Array.isArray(questions) || questions.length === 0) return false;
      const readers = new Map<string, () => string>();
      for (const raw of questions) {
        const question = record(raw);
        if (!question || typeof question.id !== 'string' || readers.has(question.id)) return false;
        const label = text(question.question) || text(question.header) || question.id;
        const options = Array.isArray(question.options) ? question.options.map(record).filter((v): v is RecordValue => !!v) : [];
        if (options.some(option => typeof option.label !== 'string')) return false;
        const choices = options.map((option, index) => ({ label: text(option.label), value: String(index) }));
        const permitsOther = question.isOther === true || options.length === 0;
        if (permitsOther && options.length) choices.push({ label: 'Other (write an answer)', value: 'other' });
        const choice = options.length ? select(label, choices) : undefined;
        let other: HTMLInputElement | undefined;
        if (permitsOther) {
          other = document.createElement('input'); other.type = question.isSecret === true ? 'password' : 'text';
          other.autocomplete = 'off'; labelField(options.length ? `${label} — other answer` : label, other);
        }
        readers.set(question.id, () => {
          if (!choice || choice.value === 'other') {
            if (!other?.value.trim()) throw new Error(`Enter an answer for ${label}.`);
            return other.value;
          }
          if (choice.value === '') throw new Error(`Choose an answer for ${label}.`);
          const chosen = options[Number(choice.value)];
          if (!chosen || String(Number(choice.value)) !== choice.value) throw new Error('Invalid option.');
          return text(chosen.label);
        });
      }
      add('Send answers', () => ({ answers: Object.fromEntries([...readers].map(([id, read]) => [id, { answers: [read()] }])) }));
      break;
    }
    case 'item/permissions/requestApproval': {
      const permissions = record(control.params.permissions);
      if (!permissions) return false;
      const detail = document.createElement('pre'); detail.textContent = JSON.stringify(permissions, null, 2); section.append(detail);
      add('Allow requested permissions for this turn', () => ({ permissions, scope: 'turn' }));
      break;
    }
    case 'mcpServer/elicitation/request': {
      // URL/openai modes need a provider-specific interaction; do not pretend
      // that an empty accept response completes those flows.
      const schema = record(control.params.requestedSchema);
      const properties = record(schema?.properties);
      if (control.params.mode !== 'form' || schema?.type !== 'object' || !properties) return false;
      const required = new Set(Array.isArray(schema.required) ? schema.required.filter((value): value is string => typeof value === 'string') : []);
      if ([...required].some(key => !Object.prototype.hasOwnProperty.call(properties, key))) return false;
      const readers = new Map<string, () => unknown>();
      for (const [key, raw] of Object.entries(properties)) {
        const fieldSchema = record(raw); if (!fieldSchema) return false;
        const label = text(fieldSchema.title) || key;
        const description = text(fieldSchema.description);
        if (fieldSchema.type === 'string') {
          let values: Array<{ label: string; value: string }> | undefined;
          if (Array.isArray(fieldSchema.enum)) {
            if (!fieldSchema.enum.every(value => typeof value === 'string')) return false;
            values = fieldSchema.enum.map(value => ({ label: value as string, value: value as string }));
          } else if (Array.isArray(fieldSchema.oneOf)) {
            const options = fieldSchema.oneOf.map(record); if (options.some(option => !option || typeof option.const !== 'string')) return false;
            values = options.map(option => ({ value: option!.const as string, label: text(option!.title) || option!.const as string }));
          }
          if (values) {
            // Index values distinguish an offered empty string from no choice.
            const field = select(label, values.map((option, index) => ({ label: option.label, value: String(index) })), description);
            readers.set(key, () => field.value === '' ? undefined : values![Number(field.value)]?.value);
          } else {
            const field = document.createElement('input'); field.type = 'text';
            if (typeof fieldSchema.minLength === 'number') field.minLength = fieldSchema.minLength;
            if (typeof fieldSchema.maxLength === 'number') field.maxLength = fieldSchema.maxLength;
            labelField(label, field, description); readers.set(key, () => !required.has(key) && field.value === '' ? undefined : field.value);
          }
        } else if (fieldSchema.type === 'number' || fieldSchema.type === 'integer') {
          const field = document.createElement('input'); field.type = 'number'; field.step = fieldSchema.type === 'integer' ? '1' : 'any';
          if (typeof fieldSchema.minimum === 'number') field.min = String(fieldSchema.minimum);
          if (typeof fieldSchema.maximum === 'number') field.max = String(fieldSchema.maximum);
          labelField(label, field, description); readers.set(key, () => field.value === '' ? undefined : field.valueAsNumber);
        } else if (fieldSchema.type === 'boolean') {
          const field = select(label, [{ label: 'Yes', value: 'true' }, { label: 'No', value: 'false' }], description);
          readers.set(key, () => field.value === '' ? undefined : field.value === 'true');
        } else if (fieldSchema.type === 'array') {
          const items = record(fieldSchema.items); if (!items || items.type !== 'string') return false;
          const options = Array.isArray(items.enum) ? items.enum.map(value => ({ value, label: value }))
            : Array.isArray(items.anyOf) ? items.anyOf.map(value => ({ value: record(value)?.const, label: record(value)?.title ?? record(value)?.const })) : undefined;
          if (!options || options.some(option => typeof option.value !== 'string')) return false;
          const legend = document.createElement('p'); legend.textContent = label; section.append(legend);
          const choices = options.map(option => {
            const field = document.createElement('input'); field.type = 'checkbox'; labelField(text(option.label), field);
            return { field, value: option.value as string };
          });
          readers.set(key, () => {
            const values = choices.filter(choice => choice.field.checked).map(choice => choice.value);
            return values.length || required.has(key) ? values : undefined;
          });
        } else return false;
      }
      add('Send form', () => ({ action: 'accept', content: Object.fromEntries([...readers].flatMap(([key, read]) => {
        const value = read(); if (value === undefined && required.has(key)) throw new Error(`Complete ${key}.`);
        return value === undefined ? [] : [[key, value]];
      })) }));
      break;
    }
  }
  card.append(section);
  for (const [label, read] of actions) addAction(label, read);
  return true;
}
