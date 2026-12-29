/// <reference lib="dom" />

/** The deliberately small jsdom surface used by the webview security spec. */
declare module 'jsdom' {
    export class JSDOM {
        constructor(html: string, options: { runScripts: 'dangerously' });
        readonly window: { document: Document };
    }
}
