export type Language = 'en' | 'ru';
export type Message = string | readonly [english: string, russian: string];

export function messageIn(message: Message, language: Language = 'en'): string {
  return typeof message === 'string' ? message : message[language === 'ru' ? 1 : 0];
}
