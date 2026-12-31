"""Build step: compile the football simulator once, then prove a fresh process can load the result.

Usage in the build command:  pip install -r requirements.txt && python -m app.build_sim
"""
import subprocess
import sys

CHECK = "from app.football_routes import _warm, warm_up; warm_up(); print(_warm['seconds'])"


def main():
    from .football_routes import warm_up
    from .footsim import READY
    READY.unlink(missing_ok=True)
    warm_up()
    seconds = float(subprocess.run([sys.executable, "-c", CHECK], capture_output=True, text=True, check=True).stdout.strip().splitlines()[-1])
    if seconds > 10:
        sys.exit(f"Compiled simulator was not reused ({seconds}s to load), so it would be compiled again on the server.")
    READY.write_text("compiled\n")
    print(f"Football simulator compiled; loads in {seconds}s.")


if __name__ == "__main__":
    main()
