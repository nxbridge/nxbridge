
export function questionForm(items, intro) {
  if (!Array.isArray(items) || !items.length || items.length > 4) return undefined;
  if (items.some(item => !item.isOther || !Array.isArray(item.options) || item.options.length < 2 || item.options.length > 4 ||
    new Set(item.options.map(option => option.label)).size !== item.options.length)) return undefined;
  const questions = items.map((item, index) => ({
    question: index || !intro ? item.question : intro + '\n\n' + item.question,
    header: item.header,
    options: item.options,
    multiSelect: item.multiSelect,
  }));
  if (new Set(questions.map(question => question.question)).size !== questions.length) return undefined;
  return { questions, interpret({ answers, annotations } = {}) {
    const content = {};
    const notes = [];
    for (const [index, item] of items.entries()) {
      const answer = answers?.[questions[index].question];
      if (typeof answer !== 'string' || !answer.trim()) return undefined;

      Object.defineProperty(content, item.id, { value: answer, enumerable: true });
      if (annotations && Object.hasOwn(annotations, questions[index].question)) notes.push([item.question, annotations[questions[index].question]]);
    }
    return { action: 'accept', content, ...(notes.length ? { annotations: Object.fromEntries(notes) } : {}) };
  } };
}
