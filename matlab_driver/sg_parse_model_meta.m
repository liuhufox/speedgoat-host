function m = sg_parse_model_meta(file)
% Parse declarations as text. Never run the selected model during inspection.
[folder, name] = fileparts(file);
m.name = name;
m.folder = folder;
hasStd = exist(fullfile(folder, 'pwm_adc_sync', 'mpcc_irq_log_schema.m'), 'file') == 2;
hasFt  = exist(fullfile(folder, 'pwm_adc_sync', 'mpcc_ft_irq_log_schema.m'), 'file') == 2;
m.irq = hasStd || hasFt;
if hasStd
    m.irqKind = 'std';
elseif hasFt
    m.irqKind = 'ft';
else
    m.irqKind = '';
end
metaDir = folder;
if exist(fullfile(folder, 'slrt_build', [name 'bio.m']), 'file') == 2 ...
        && exist(fullfile(folder, 'slrt_build', [name 'pt.m']), 'file') == 2
    metaDir = fullfile(folder, 'slrt_build');
end
m.params = entries(fullfile(metaDir, [name 'pt.m']), 'pt');
m.signals = entries(fullfile(metaDir, [name 'bio.m']), 'bio');
m.init = struct;
f = fullfile(folder, 'init.m');
if exist(f, 'file')
    pairs = regexp(fileread(f), '(?m)^\s*(\w+)\s*=\s*([^;\r\n%]+)', 'tokens');
    for k = 1:numel(pairs)
        if isvarname(pairs{k}{1})
            m.init.(pairs{k}{1}) = strtrim(pairs{k}{2});
        end
    end
end
end

function out = entries(path, tag)
out = struct([]);
if ~exist(path, 'file'), return, end
s = fileread(path);
items = regexp(s, [tag '\((\d+)\)\.(\w+)\s*=\s*(''(?:[^'']|'''')*''|[^;\r\n]+);'], 'tokens');
for k = 1:numel(items)
    item = items{k};
    key = item{2}; value = strtrim(item{3});
    if ~ismember(key, {'blockname', 'paramname', 'class', 'nrows', 'ncols', 'portIdx', 'blkName', 'sigName', 'sigWidth'}), continue, end
    if value(1) == ''''
        value = strrep(value(2:end-1), '''''', '''');
    else
        value = str2double(value);
    end
    out(str2double(item{1})).(key) = value;
end
end
