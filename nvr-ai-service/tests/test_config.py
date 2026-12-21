import pytest

from nvr_ai.config import DEFAULT_ORIGINS, HOST, from_env


def test_defaults_are_local_only():
    cfg = from_env({})
    assert cfg.host == HOST == '127.0.0.1'
    assert cfg.port == 8797
    assert cfg.origins == DEFAULT_ORIGINS
    assert cfg.provider == 'trt'


@pytest.mark.parametrize('env, message', [
    ({'NVR_AI_ORIGINS': 'https://example.com'}, "this PC's own pages"),
    ({'NVR_AI_ORIGINS': 'http://127.0.0.1.evil.com:80'}, "this PC's own pages"),
    ({'NVR_AI_PROVIDER': 'fp16'}, 'NVR_AI_PROVIDER'),
    ({'NVR_AI_PORT': '80'}, 'NVR_AI_PORT'),
    ({'NVR_AI_DFINE_SIZES': '480'}, 'NVR_AI_DFINE_SIZES'),
    ({'NVR_AI_DFINE_BATCHES': '2,4'}, 'NVR_AI_DFINE_BATCHES'),
])
def test_unsafe_or_unknown_settings_are_refused(env, message):
    with pytest.raises(ValueError, match=message):
        from_env(env)


def test_origins_and_shapes_can_be_narrowed():
    cfg = from_env({'NVR_AI_ORIGINS': 'http://127.0.0.1:9000', 'NVR_AI_DFINE_SIZES': '320', 'NVR_AI_DFINE_BATCHES': '1,4'})
    assert cfg.origins == ('http://127.0.0.1:9000',)
    assert cfg.dfine_sizes == (320,) and cfg.dfine_batches == (1, 4)
