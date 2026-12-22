// An error as a log line: its stack, plus what the database actually said.
// Sequelize's own stack often reads only "Error at Query.run". The failing SQL
// and Postgres's `detail` are left out on purpose: they can carry customer data.
export const describeError = (err) => {
    if (!(err instanceof Error)) return String(err);
    const cause = err.original ?? err.parent ?? err.cause;
    const facts = [
        ["name", err.name],
        ["message", err.message],
        ["cause", cause?.message === err.message ? null : cause?.message],
        ["code", cause?.code ?? err.code],
        ["table", cause?.table],
        ["column", cause?.column],
        ["constraint", cause?.constraint],
    ]
        .filter(([, value]) => value)
        .map(([key, value]) => `${key}=${value}`)
        .join(" ");
    return `${facts}\n${err.stack ?? ""}`.trim();
};
