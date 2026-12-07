window.__ModuleLoader__.load({
  id: 'dsh-deepseek-web-bridge',
  factory(require) {
    // The import panel is the next delivery step; the Host half already owns
    // the routes and the /bridge-import command. Registering nothing keeps the
    // bundle inert instead of drawing a placeholder in the page.
    return {
      inject: [],
      apply() {},
    };
  },
});
