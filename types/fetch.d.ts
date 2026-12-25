/** Streaming request bodies need it in workerd and Node; the standard libraries' types leave it out. */
interface RequestInit {
  duplex?: 'half';
}
