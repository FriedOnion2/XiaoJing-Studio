"""Output only peak levels from the authorized Windows playback scope."""
import sys
import time

from pycaw.pycaw import AudioUtilities, IAudioMeterInformation
from comtypes import CLSCTX_ALL


def meters(target):
    if not target:
        speakers = AudioUtilities.GetSpeakers()
        device = getattr(speakers, "_dev", speakers)
        interface = device.Activate(IAudioMeterInformation._iid_, CLSCTX_ALL, None)
        yield interface.QueryInterface(IAudioMeterInformation)
        return
    for session in AudioUtilities.GetAllSessions():
        try:
            process = session.Process
            if process and process.name().casefold() == target:
                yield session._ctl.QueryInterface(IAudioMeterInformation)
        except (OSError, RuntimeError):
            continue


def main(target):
    while True:
        sources = list(meters(target))
        for _ in range(10):
            peak = 0.0
            for _ in range(10):
                for source in sources:
                    peak = max(peak, source.GetPeakValue())
                time.sleep(0.05)
            print(round(peak, 4), flush=True)


if __name__ == "__main__":
    main(sys.argv[1].casefold())
