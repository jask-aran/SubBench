import sys


def main() -> int:
    # The collector's own two processes skip the command line, which imports everything.
    if sys.argv[1:2] == ["_idle"]:
        from .idle import main as idle

        return idle(sys.argv[2:])
    if sys.argv[1:2] == ["_pass"]:
        from .worker import main as worker

        return worker(sys.argv[2:])
    from .cli import main as cli

    return cli()


if __name__ == "__main__":
    raise SystemExit(main())
