///|
fn main {
  @buffer.install()
  @stream.install()
  @path.install()
  install_scheduler()
  @utilities.install()
  @fs.install()
  @net.install()
  @http.install()
  @web.install()
  install_resolver()
}
