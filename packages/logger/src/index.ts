const LogLevel = {
  Info: 'INFO',
  Error: 'ERROR',
  Warning: 'WARNING',
} as const;

type LogLevel = (typeof LogLevel)[keyof typeof LogLevel];

export class Logger {
  public static info(message: string) {
    const formattedMessage = Logger.getFormattedMessage(LogLevel.Info, message);
    console.info(formattedMessage);
  }

  public static error(message: string, error?: unknown) {
    const formattedMessage = Logger.getFormattedMessage(
      LogLevel.Error,
      message,
    );
    if (error !== undefined) {
      console.error(formattedMessage, error);
    } else {
      console.error(formattedMessage);
    }
    console.trace();
  }

  public static warning(message: string) {
    const formattedMessage = Logger.getFormattedMessage(
      LogLevel.Warning,
      message,
    );
    console.warn(formattedMessage);
  }

  private static getFormattedMessage(level: LogLevel, message: string) {
    const date = new Date();
    const dateString = date.toISOString();

    return `[${level}][${dateString}] ${message}`;
  }
}
