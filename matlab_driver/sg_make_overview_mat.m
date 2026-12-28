function outFile = sg_make_overview_mat(dirIn, outFile)
%SG_MAKE_OVERVIEW_MAT Extract compact Level-5 (-v6) overview waveforms from a saved run folder.
% Supports both IRQ FIFO runs (irq_10k.mat, width 29 or 33) and standard File Scope runs (scope*.mat).
if ~exist(dirIn, 'dir')
    error('Overview:MissingDir', 'Directory does not exist: %s', dirIn);
end
[outParent, ~, ~] = fileparts(outFile);
if ~isempty(outParent) && ~exist(outParent, 'dir')
    mkdir(outParent);
end

ov = struct();
irqMat = fullfile(dirIn, 'irq_10k.mat');
if exist(irqMat, 'file') == 2
    S = load(irqMat, 'frames', 'header', 'irqTail');
    assert(isfield(S, 'header') && isfield(S, 'frames'), 'irq_10k.mat missing header/frames');
    header = double(S.header);
    frames = double(S.frames);
    frameWidth = size(frames, 2);
    assert(frameWidth >= 25, 'Unexpected IRQ frame width: %d', frameWidth);

    goodPkt = isfinite(header(:, 4)) & header(:, 4) >= 1 & header(:, 4) <= 2 ...
        & isfinite(header(:, 12)) & header(:, 12) >= 0;
    firstIdx = find(goodPkt, 1, 'first');
    assert(~isempty(firstIdx), 'No valid IRQ packet found in irq_10k.mat');
    epoch = header(firstIdx, 12);
    gen = header(firstIdx, 13);
    goodPkt = goodPkt & (header(:, 12) == epoch) & (header(:, 13) == gen);

    validSlot = reshape([goodPkt & header(:, 4) >= 1, goodPkt & header(:, 4) >= 2].', [], 1);
    F = frames(validSlot, :);

    if isfield(S, 'irqTail') && ~isempty(S.irqTail) && numel(S.irqTail) >= 13 + frameWidth
        tailVec = double(S.irqTail(:).');
        th = tailVec(1:13);
        if th(11) == 1 && th(12) == epoch && th(13) == gen && isfinite(th(4)) && th(4) >= 1
            nTail = min(floor(th(4)), floor((numel(tailVec) - 13) / frameWidth));
            if nTail >= 1
                tf = reshape(tailVec(14 : 13 + nTail * frameWidth), frameWidth, []).';
                if ~isempty(F)
                    lastSeq = max(F(:, 2));
                    tf = tf(isfinite(tf(:, 2)) & tf(:, 2) > lastSeq, :);
                end
                if ~isempty(tf)
                    F = [F; tf]; %#ok<AGROW>
                end
            end
        end
    end

    F = F(isfinite(F(:, 1)) & F(:, 1) >= epoch & isfinite(F(:, 2)), :);
    [~, uniqIdx] = unique(F(:, 2), 'stable');
    F = F(uniqIdx, :);
    assert(~isempty(F), 'No valid IRQ frames after filtering');

    ov.kind = double(1);
    if all(abs(F(:, 17:19)) < 1e-9, 'all') && all(abs(F(:, 23:25)) < 1e-9, 'all')
        ov.num_phases = double(3);
    else
        ov.num_phases = double(6);
    end
    ov.t_s = double(F(:, 1) - epoch);
    ov.n_meas = single(F(:, 3));
    ov.id_meas = single(F(:, 4));
    ov.iq_meas = single(F(:, 5));
    ov.id_ref = single(F(:, 10));
    ov.iq_ref = single(F(:, 11));
    ov.ix = single(F(:, 12));
    ov.iy = single(F(:, 13));
    ov.ia = single(F(:, 14));
    ov.ib = single(F(:, 15));
    ov.ic = single(F(:, 16));
    ov.iu = single(F(:, 17));
    ov.iv = single(F(:, 18));
    ov.iw = single(F(:, 19));
    ov.duty_a = single(F(:, 20));
    ov.duty_b = single(F(:, 21));
    ov.duty_c = single(F(:, 22));
    ov.duty_u = single(F(:, 23));
    ov.duty_v = single(F(:, 24));
    ov.duty_w = single(F(:, 25));

    % Optional 1 kHz n_ref extracted from non-IRQ scope*.mat files
    scList = dir(fullfile(dirIn, 'scope*.mat'));
    foundNref = false;
    for k = 1:numel(scList)
        if foundNref, break; end
        try
            scS = load(fullfile(dirIn, scList(k).name), 'data');
            if ~isfield(scS, 'data') || ~isstruct(scS.data) ...
                    || ~isfield(scS.data, 'signalNames') || ~isfield(scS.data, 'data')
                continue;
            end
            names = scS.data.signalNames;
            mat = scS.data.data;
            if isempty(mat) || size(mat, 2) < 2, continue; end
            if any(contains(names, 'QUEUE/p1')), continue; end
            for j = 1:min(numel(names), size(mat, 2) - 1)
                nm = lower(char(names{j}));
                if ~isempty(regexp(nm, '(^|/)(n_ref|clamp_speed_ref|exp_speed_target_rpm)(/s1)?$', 'once'))
                    tRef = double(mat(:, end));
                    yRef = single(mat(:, j));
                    ok = isfinite(tRef) & isfinite(yRef);
                    if any(ok)
                        ov.t_nref_s = tRef(ok);
                        ov.n_ref = yRef(ok);
                        foundNref = true;
                        break;
                    end
                end
            end
        catch
        end
    end
else
    % Standard non-IRQ File Scope model
    scList = dir(fullfile(dirIn, 'scope*.mat'));
    assert(~isempty(scList), 'No irq_10k.mat or scope*.mat found in %s', dirIn);
    ov.kind = double(2);
    sigIdx = 0;
    for k = 1:numel(scList)
        try
            scS = load(fullfile(dirIn, scList(k).name), 'data');
            if ~isfield(scS, 'data') || ~isstruct(scS.data) || ~isfield(scS.data, 'data')
                continue;
            end
            mat = scS.data.data;
            names = scS.data.signalNames;
            if isempty(mat) || size(mat, 2) < 2, continue; end
            tVec = double(mat(:, end));
            for j = 1:min(numel(names), size(mat, 2) - 1)
                sigIdx = sigIdx + 1;
                if sigIdx > 16, break; end
                rawName = regexprep(char(names{j}), '^.*/', '');
                cleanName = regexprep(rawName, '[^A-Za-z0-9_]', '_');
                if isempty(cleanName) || ~isletter(cleanName(1))
                    cleanName = sprintf('sig_%02d_%s', sigIdx, cleanName);
                end
                cleanName = cleanName(1:min(numel(cleanName), 48));
                if isfield(ov, cleanName)
                    cleanName = sprintf('%s_%02d', cleanName(1:min(numel(cleanName), 44)), sigIdx);
                end
                if ~isfield(ov, 't_s')
                    ov.t_s = tVec;
                end
                ov.(cleanName) = single(mat(:, j));
            end
        catch
        end
    end
    assert(isfield(ov, 't_s'), 'No readable waveform signals found in scope*.mat');
end

tmpOut = [outFile '.tmp.mat'];
save(tmpOut, '-struct', 'ov', '-v6');
movefile(tmpOut, outFile, 'f');
end
