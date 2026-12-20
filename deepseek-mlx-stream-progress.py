"""Run an existing mlx-lm worker with SSE progress while it buffers tool calls."""

from contextvars import ContextVar
from functools import partial
import logging
import runpy
import sys
import time


def install_progress(server, interval=10, clock=time.monotonic):
    current_handler = ContextVar('mlx_stream_handler', default=None)

    class StreamingHandler(server.APIHandler):
        def handle_completion(self, request, stop_words):
            token = current_handler.set(self if self.stream else None)
            try:
                return super().handle_completion(request, stop_words)
            finally:
                current_handler.reset(token)

    class StreamingGenerator(server.ResponseGenerator):
        def generate(self, request, generation_args, progress_callback=None):
            context, tokens = super().generate(request, generation_args, progress_callback)
            handler = current_handler.get()
            if handler is None:
                return context, tokens

            def report_progress():
                next_report = clock() + interval
                for count, token in enumerate(tokens, 1):
                    now = clock()
                    if now >= next_report:
                        # A comment does not change the streamed model result.
                        # Only send it after the decoder actually yields a token.
                        handler.wfile.write(f': generated {count} tokens\n\n'.encode())
                        handler.wfile.flush()
                        logging.info('Decode progress: %s tokens', count)
                        next_report = now + interval
                    yield token

            return context, report_progress()

    server.ResponseGenerator = StreamingGenerator
    server._run_http_server = partial(server._run_http_server, handler_class=StreamingHandler)


if __name__ == '__main__':
    from mlx_lm import server

    original_main = server.main

    def main_with_progress():
        # The original launch script sets its context cap and loading flags before main.
        install_progress(server)
        original_main()

    server.main = main_with_progress
    sys.argv = sys.argv[1:]
    runpy.run_path(sys.argv[0], run_name='__main__')
