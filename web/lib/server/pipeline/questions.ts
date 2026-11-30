import { fireUserMessage } from './triggers';
import { answerUnscopedQuestion, readWaitingQuestion } from '../workspace/repository';

// Answering an agent's question: a chosen option or the user's own words. In a
// project the answer is a user message, which closes every task waiting there
// and wakes the Lead with it; outside a project a fresh Lead run continues.

export function answerQuestion(workspaceId: string, input: { taskId: unknown; answer: unknown }): { answered: true } {
  if (typeof input.taskId !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(input.taskId)) throw new TypeError('Choose a question to answer.');
  const answer = typeof input.answer === 'string' ? input.answer.trim() : '';
  if (answer.length < 1 || answer.length > 1200) throw new TypeError('Write an answer of up to 1,200 characters.');
  const { task, question } = readWaitingQuestion(workspaceId, input.taskId);
  if (task.projectId) {
    fireUserMessage(workspaceId, { projectId: task.projectId, messageId: `answer:${task.id}`, message: `Answer to "${question.slice(0, 400)}": ${answer}` });
  } else {
    answerUnscopedQuestion(workspaceId, task.id, question, answer);
  }
  return { answered: true };
}
